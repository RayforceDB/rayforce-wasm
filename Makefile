# RayforceDB WASM Build System
# Compiles RayforceDB to WebAssembly using Emscripten
#
# This is the definitive Makefile for WASM builds.
# All WASM-specific build configuration is managed here.

# ============================================================================
# Project Structure
# ============================================================================

RAYFORCE_GITHUB = https://github.com/RayforceDB/rayforce.git
# Pin production builds to a released engine tag. The upstream repository's
# default branch is `dev`, so cloning without a ref can package unreleased code.
RELEASED_CORE_VERSION := 3.5.0
RELEASED_CORE_COMMIT := 61a56d835f6c0d0b1ffe4dc82e33537b184de9da
RAYFORCE_REF ?= v$(RELEASED_CORE_VERSION)
RAYFORCE_COMMIT ?= $(RELEASED_CORE_COMMIT)
EXEC_DIR = $(shell pwd)
BUILD_DIR = $(EXEC_DIR)/build
DIST_DIR = $(EXEC_DIR)/dist
SRC_DIR = $(EXEC_DIR)/src
OBJ_DIR = $(BUILD_DIR)/obj
RAYFORCE_PATCH ?= $(EXEC_DIR)/patches/rayforce-v3.5.0-wasm.patch

# Use the pinned nested checkout by default; external source requires an explicit override.
# Core layout: public umbrella header in include/, sources nested under src/{core,io,lang,mem,ops,store,table,vec}.
RAYFORCE_SRC_DIR ?= $(SRC_DIR)/rayforce-repo
RAYFORCE_SRC     = $(RAYFORCE_SRC_DIR)/src
RAYFORCE_INC     = $(RAYFORCE_SRC_DIR)/include

# ============================================================================
# Emscripten Toolchain
# ============================================================================

CC = emcc
AR = emar
STD = c17
EMSCRIPTEN_VERSION ?= 6.0.6

# Rayforce version/build metadata comes from the engine checkout, not this
# wrapper repository.
RAYFORCE_SOURCE_COMMIT := $(shell git -C $(RAYFORCE_SRC_DIR) rev-parse HEAD 2>/dev/null)
RAYFORCE_VERSION ?= $(shell git -C $(RAYFORCE_SRC_DIR) describe --tags --exact-match --match 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null | sed 's/^v//')
ifeq ($(strip $(RAYFORCE_VERSION)),)
  # A shallow fetch may not install a local tag. Recognize only the known
  # released source SHA; never turn an arbitrary REF label into engine metadata.
  ifeq ($(RAYFORCE_SOURCE_COMMIT),$(RELEASED_CORE_COMMIT))
    RAYFORCE_VERSION := $(RELEASED_CORE_VERSION)
  else
    RAYFORCE_VERSION := 0.0.0
  endif
endif
# Keep numeric C macros valid when an explicitly selected preview has a suffix.
VERSION_NUMERIC := $(firstword $(subst -, ,$(RAYFORCE_VERSION)))
VERSION_MAJOR := $(word 1,$(subst ., ,$(VERSION_NUMERIC)))
VERSION_MINOR := $(word 2,$(subst ., ,$(VERSION_NUMERIC)))
VERSION_PATCH := $(word 3,$(subst ., ,$(VERSION_NUMERIC)))
RAYFORCE_GIT_COMMIT := $(shell git -C $(RAYFORCE_SRC_DIR) rev-parse --short HEAD 2>/dev/null || echo "unknown")
BUILD_DATE := $(shell date -u +%Y-%m-%d)

RAYFORCE_DEFS = \
	-DRAYFORCE_GIT_COMMIT=\"$(RAYFORCE_GIT_COMMIT)\" \
	-DRAYFORCE_BUILD_DATE=\"$(BUILD_DATE)\" \
	-DRAY_VERSION_MAJOR=$(VERSION_MAJOR) \
	-DRAY_VERSION_MINOR=$(VERSION_MINOR) \
	-DRAY_VERSION_PATCH=$(VERSION_PATCH) \
	-DRAYFORCE_VERSION=\"$(RAYFORCE_VERSION)\"

# ============================================================================
# WASM Compilation Flags
# ============================================================================

# Release optimization flags (matching original rayforce wasm target)
# -fPIC              : Position independent code
# -Wall              : All warnings
# -std=c17           : C17 standard
# -O3                : Maximum optimization
# -msimd128          : Enable SIMD instructions (WASM SIMD)
# -fassociative-math : Allow reassociation of FP operations
# -ftree-vectorize   : Enable auto-vectorization
# -fno-math-errno    : Don't set errno for math functions
# -funroll-loops     : Unroll loops for performance
# -DSYS_MALLOC       : Use system malloc (required for WASM)

WASM_CFLAGS = -fPIC -Wall -std=$(STD) -O3 -msimd128 \
	-fassociative-math -ftree-vectorize -fno-math-errno \
	-ffp-contract=fast -fno-signed-zeros -fno-trapping-math -funroll-loops \
	-DSYS_MALLOC $(RAYFORCE_DEFS)

# Match the core codec's strict arithmetic even in the optimized WASM build.
STRICT_FP_CFLAGS = -fno-fast-math -fno-unsafe-math-optimizations -fno-associative-math -fno-reciprocal-math -fsigned-zeros -ffp-contract=off
FP_STRICT_store/enc_alp = $(STRICT_FP_CFLAGS)
FP_STRICT_ops/aggseq = $(STRICT_FP_CFLAGS)
FP_STRICT_ops/comom = $(STRICT_FP_CFLAGS)

# The core's grouped queries need more than Emscripten's 64 KB default stack.
# Release builds have no overflow check, so an overrun would silently write
# into the static data below the stack.
WASM_STACK_SIZE ?= 1048576

# Debug flags for development
# -g                 : Debug symbols
# -O0                : No optimization (for debugging)
# -DDEBUG            : Enable debug assertions
# -DSYS_MALLOC       : Use system malloc

DEBUG_CFLAGS = -fPIC -Wall -std=$(STD) -g -O0 -DDEBUG -DSYS_MALLOC \
	$(RAYFORCE_DEFS)

# ============================================================================
# Emscripten Linker Flags
# ============================================================================

# ALLOW_MEMORY_GROWTH : Allow dynamic memory allocation
# MODULARIZE          : Export as ES6 module factory
# EXPORT_ES6          : Use ES6 module syntax
# EXPORT_NAME         : Name of the factory function

WASM_LDFLAGS = \
	-s ALLOW_MEMORY_GROWTH=1 \
	-s STACK_SIZE=$(WASM_STACK_SIZE) \
	-s WASM_BIGINT=0 \
	-s MODULARIZE=1 \
	-s EXPORT_ES6=1 \
	-s EXPORT_NAME="createRayforce" \
	-s ENVIRONMENT='web,node'

# Debug linker flags
# ASSERTIONS          : Runtime assertions
# SAFE_HEAP           : Heap bounds checking
# STACK_OVERFLOW_CHECK: Stack overflow detection

DEBUG_LDFLAGS = \
	-s ALLOW_MEMORY_GROWTH=1 \
	-s STACK_SIZE=$(WASM_STACK_SIZE) \
	-s WASM_BIGINT=0 \
	-s MODULARIZE=1 \
	-s EXPORT_ES6=1 \
	-s EXPORT_NAME="createRayforce" \
	-s ASSERTIONS=2 \
	-s SAFE_HEAP=1 \
	-s STACK_OVERFLOW_CHECK=2

# ============================================================================
# Exported Functions & Runtime Methods
# ============================================================================

# Functions exported to JavaScript.
# Names map to C symbols with a leading underscore (Emscripten convention).
# Naming is kept stable across the v2 migration — JS SDK cwraps these names.
EXPORTED_FUNCTIONS = [ \
	'_main', \
	'_malloc', \
	'_free', \
	'_version_str', \
	'_eval_cmd', \
	'_get_cmd_counter', \
	'_reset_cmd_counter', \
	'_strof_obj', \
	'_ray_release', \
	'_ray_retain', \
	'_TYPE_CODE_LIST', \
	'_TYPE_CODE_B8', \
	'_TYPE_CODE_U8', \
	'_TYPE_CODE_I16', \
	'_TYPE_CODE_I32', \
	'_TYPE_CODE_I64', \
	'_TYPE_CODE_F32', \
	'_TYPE_CODE_F64', \
	'_TYPE_CODE_DATE', \
	'_TYPE_CODE_TIME', \
	'_TYPE_CODE_TIMESTAMP', \
	'_TYPE_CODE_TIMESPAN', \
	'_TYPE_CODE_GUID', \
	'_TYPE_CODE_SYM', \
	'_TYPE_CODE_STR', \
	'_TYPE_CODE_TABLE', \
	'_TYPE_CODE_DICT', \
	'_TYPE_CODE_LAMBDA', \
	'_TYPE_CODE_NULL', \
	'_TYPE_CODE_ERR', \
	'_get_obj_type', \
	'_get_obj_len', \
	'_is_obj_atom', \
	'_is_obj_vector', \
	'_is_obj_null', \
	'_null_obj', \
	'_is_obj_error', \
	'_get_error_info', \
	'_get_error_message', \
	'_get_error_code', \
	'_get_error_trace', \
	'_get_obj_rc', \
	'_get_data_ptr', \
	'_get_element_size', \
	'_get_data_byte_size', \
	'_init_b8', \
	'_init_u8', \
	'_init_i16', \
	'_init_i32', \
	'_init_i64', \
	'_init_f32', \
	'_init_f64', \
	'_init_date', \
	'_init_time', \
	'_init_timestamp', \
	'_init_timespan_parts', \
	'_init_i64_parts', \
	'_init_timestamp_parts', \
	'_read_i64_lo', \
	'_read_i64_hi', \
	'_timespan_vec_mark_nulls', \
	'_timespan_vec_set_parts', \
	'_read_timespan_lo', \
	'_read_timespan_hi', \
	'_init_symbol_str', \
	'_init_string_str', \
	'_read_b8', \
	'_read_u8', \
	'_read_i16', \
	'_read_i32', \
	'_read_i64', \
	'_read_f32', \
	'_read_f64', \
	'_read_date', \
	'_read_time', \
	'_read_timestamp', \
	'_read_symbol_id', \
	'_symbol_to_str', \
	'_symbol_vec_get', \
	'_str_atom_ptr', \
	'_str_atom_len', \
	'_str_vec_get', \
	'_read_csv', \
	'_init_vector', \
	'_init_list', \
	'_vec_at_idx', \
	'_vec_set_idx', \
	'_vec_push', \
	'_vec_insert', \
	'_fill_i64_vec', \
	'_fill_i32_vec', \
	'_fill_f64_vec', \
	'_init_dict', \
	'_dict_keys', \
	'_dict_vals', \
	'_dict_get', \
	'_dict_has', \
	'_dict_key_type', \
	'_init_table', \
	'_table_keys', \
	'_table_vals', \
	'_table_col', \
	'_table_row', \
	'_table_count', \
	'_query_select', \
	'_query_update', \
	'_table_insert', \
	'_table_upsert', \
	'_intern_symbol', \
	'_global_set', \
	'_dispose_owned_error', \
	'_get_type_name', \
	'_emscripten_stack_get_base', \
	'_emscripten_stack_get_end', \
	'_emscripten_stack_get_current' \
]

# Emscripten runtime methods available to JavaScript
EXPORTED_RUNTIME_METHODS = [ \
	'ccall', \
	'cwrap', \
	'FS', \
	'getValue', \
	'setValue', \
	'UTF8ToString', \
	'stringToUTF8', \
	'lengthBytesUTF8', \
	'stackAlloc', \
	'stackSave', \
	'stackRestore', \
	'HEAP8', \
	'HEAP16', \
	'HEAP32', \
	'HEAPU8', \
	'HEAPU16', \
	'HEAPU32', \
	'HEAPF32', \
	'HEAPF64' \
]

# ============================================================================
# Source Files
# ============================================================================

# Target name
TARGET = rayforce

# Rayforce core sources (paths are relative to RAYFORCE_SRC = $(RAYFORCE_SRC_DIR)/src).
# Exclude:
#   - app/* — native CLI entry points (main, REPL, terminal); we provide our own main.c
#   - core/{epoll,iocp,kqueue,sock,poll}.c — platform-specific I/O multiplexing not relevant to WASM
# Files in store/ that pull non-WASM mmap/io paths get added here on first linker error.
EXCLUDE_CORE  = app/main.c app/repl.c app/term.c \
                core/crash.c core/epoll.c core/iocp.c core/kqueue.c core/sock.c core/poll.c \
                core/ipc.c
ALL_CORE_SRCS = $(wildcard $(RAYFORCE_SRC)/*/*.c)
CORE_SRCS     = $(filter-out $(addprefix $(RAYFORCE_SRC)/, $(EXCLUDE_CORE)), $(ALL_CORE_SRCS))
CORE_OBJS     = $(patsubst $(RAYFORCE_SRC)/%.c, $(OBJ_DIR)/%.o, $(CORE_SRCS))

# WASM project entry point (this project's main.c)
WASM_MAIN = $(SRC_DIR)/main.c
WASM_MAIN_OBJ = $(OBJ_DIR)/main.o

# All objects for linking
WASM_PLATFORM_OBJ = $(OBJ_DIR)/platform-stubs.o
ALL_OBJS = $(CORE_OBJS) $(WASM_MAIN_OBJ) $(WASM_PLATFORM_OBJ)

# Keep DEBUG objects independent; release paths and archive stay unchanged.
DEBUG_OBJ_DIR = $(BUILD_DIR)/obj-debug
DEBUG_CORE_OBJS = $(patsubst $(RAYFORCE_SRC)/%.c, $(DEBUG_OBJ_DIR)/%.o, $(CORE_SRCS))
DEBUG_ALL_OBJS = $(DEBUG_CORE_OBJS) $(DEBUG_OBJ_DIR)/main.o $(DEBUG_OBJ_DIR)/platform-stubs.o

# ============================================================================
# Default Target
# ============================================================================

default: wasm

# ============================================================================
# Source Management
# ============================================================================

# Pull rayforce sources from GitHub
# Clone rayforce repo (for CI or fresh setup)
pull:
	@echo "⬇️  Fetching rayforce $(RAYFORCE_REF), verifying $(RAYFORCE_COMMIT)..."
	@sh scripts/fetch-core.sh "$(SRC_DIR)/rayforce-repo" "$(RAYFORCE_GITHUB)" "$(RAYFORCE_REF)" "$(RAYFORCE_COMMIT)" "$(RAYFORCE_PATCH)"
	@echo "✅ Verified and patched core at $(SRC_DIR)/rayforce-repo"

# ============================================================================
# Build Rules
# ============================================================================

# Check if emcc is available
check-emcc:
	@which emcc > /dev/null || (echo "❌ Emscripten not found. Please install emsdk and run 'source emsdk_env.sh'" && exit 1)
	@actual=$$(emcc --version | sed -n '1s/.* \([0-9][0-9.]*\).*/\1/p'); \
		test "$$actual" = "$(EMSCRIPTEN_VERSION)" || \
		(echo "❌ Emscripten $(EMSCRIPTEN_VERSION) required (found $$actual)" && exit 1)

# Create build directories
$(OBJ_DIR):
	@mkdir -p $(OBJ_DIR)

$(DIST_DIR):
	@mkdir -p $(DIST_DIR)

# Compile rayforce core object files. Object paths are nested (e.g. obj/core/runtime.o,
# obj/lang/eval.o), so the recipe creates the parent dir on demand.
$(OBJ_DIR)/%.o: $(RAYFORCE_SRC)/%.c | $(OBJ_DIR)
	@mkdir -p $(@D)
	$(CC) -I$(RAYFORCE_INC) -I$(RAYFORCE_SRC) -c $< $(CFLAGS) $(FP_STRICT_$*) -o $@

# Compile WASM main entry point
$(WASM_MAIN_OBJ): $(WASM_MAIN) | $(OBJ_DIR)
	$(CC) -I$(RAYFORCE_INC) -I$(RAYFORCE_SRC) -c $< $(CFLAGS) -o $@

$(WASM_PLATFORM_OBJ): $(SRC_DIR)/platform-stubs.c | $(OBJ_DIR)
	$(CC) -I$(RAYFORCE_INC) -I$(RAYFORCE_SRC) -c $< $(CFLAGS) -o $@

# Debug compiles never read or overwrite release objects/the release archive.
$(DEBUG_OBJ_DIR)/%.o: $(RAYFORCE_SRC)/%.c
	@mkdir -p $(@D)
	$(CC) -I$(RAYFORCE_INC) -I$(RAYFORCE_SRC) -c $< $(CFLAGS) $(FP_STRICT_$*) -o $@

$(DEBUG_OBJ_DIR)/main.o: $(WASM_MAIN)
	@mkdir -p $(@D)
	$(CC) -I$(RAYFORCE_INC) -I$(RAYFORCE_SRC) -c $< $(CFLAGS) -o $@

$(DEBUG_OBJ_DIR)/platform-stubs.o: $(SRC_DIR)/platform-stubs.c
	@mkdir -p $(@D)
	$(CC) -I$(RAYFORCE_INC) -I$(RAYFORCE_SRC) -c $< $(CFLAGS) -o $@

# Build static library
$(BUILD_DIR)/lib$(TARGET).a: $(CORE_OBJS)
	$(AR) rc $@ $(CORE_OBJS)

# ============================================================================
# WASM Build Targets
# ============================================================================

# Build optimized WASM release with SDK
wasm: CFLAGS = $(WASM_CFLAGS)
wasm: check-emcc $(DIST_DIR) $(BUILD_DIR)/lib$(TARGET).a $(WASM_MAIN_OBJ) $(WASM_PLATFORM_OBJ)
	$(CC) -I$(SRC_DIR) $(CFLAGS) -o $(DIST_DIR)/$(TARGET).js \
		$(ALL_OBJS) \
		-s "EXPORTED_FUNCTIONS=$(EXPORTED_FUNCTIONS)" \
		-s "EXPORTED_RUNTIME_METHODS=$(EXPORTED_RUNTIME_METHODS)" \
		$(WASM_LDFLAGS) \
		-L$(BUILD_DIR) -l$(TARGET)
	@cp $(SRC_DIR)/rayforce.sdk.js $(DIST_DIR)/rayforce.sdk.js
	@cp $(SRC_DIR)/rayforce.umd.js $(DIST_DIR)/rayforce.umd.js
	@cp $(SRC_DIR)/index.js $(DIST_DIR)/index.js
	@cp $(SRC_DIR)/index.d.ts $(DIST_DIR)/index.d.ts
	@cp $(SRC_DIR)/rayforce.sdk.d.ts $(DIST_DIR)/rayforce.sdk.d.ts
	@echo "✅ WASM build complete: $(DIST_DIR)/$(TARGET).js"
	@echo "✅ SDK files copied: rayforce.sdk.js, rayforce.umd.js, index.js, index.d.ts, rayforce.sdk.d.ts"

# Build debug version with assertions and safety checks
wasm-debug: CFLAGS = $(DEBUG_CFLAGS)
wasm-debug: check-emcc $(DIST_DIR) $(DEBUG_ALL_OBJS)
	$(CC) -I$(SRC_DIR) $(CFLAGS) -o $(DIST_DIR)/$(TARGET)-debug.js \
		$(DEBUG_ALL_OBJS) \
		-s "EXPORTED_FUNCTIONS=$(EXPORTED_FUNCTIONS)" \
		-s "EXPORTED_RUNTIME_METHODS=$(EXPORTED_RUNTIME_METHODS)" \
		$(DEBUG_LDFLAGS)
	@echo "✅ Debug WASM build complete: $(DIST_DIR)/$(TARGET)-debug.js"

# Release objects linked with stack checks: Emscripten writes cookies at the
# stack end and instruments every SP change.  Used by test:stack-check.
STACK_CHECK_DIR = $(BUILD_DIR)/stack-check
wasm-stack-check: CFLAGS = $(WASM_CFLAGS)
wasm-stack-check: check-emcc $(BUILD_DIR)/lib$(TARGET).a $(WASM_MAIN_OBJ) $(WASM_PLATFORM_OBJ)
	@mkdir -p $(STACK_CHECK_DIR)
	$(CC) -I$(SRC_DIR) $(CFLAGS) -o $(STACK_CHECK_DIR)/$(TARGET).js \
		$(ALL_OBJS) \
		-s "EXPORTED_FUNCTIONS=$(EXPORTED_FUNCTIONS)" \
		-s "EXPORTED_RUNTIME_METHODS=$(EXPORTED_RUNTIME_METHODS)" \
		$(WASM_LDFLAGS) \
		-s STACK_OVERFLOW_CHECK=2 \
		-s ASSERTIONS=1 \
		-L$(BUILD_DIR) -l$(TARGET)
	@echo "✅ Stack-checked WASM build complete: $(STACK_CHECK_DIR)/$(TARGET).js"

# Build with preloaded examples (standalone version)
wasm-standalone: CFLAGS = $(WASM_CFLAGS)
wasm-standalone: check-emcc $(DIST_DIR) $(BUILD_DIR)/lib$(TARGET).a $(WASM_MAIN_OBJ) $(WASM_PLATFORM_OBJ)
	@mkdir -p $(BUILD_DIR)/examples
	@cp -r $(RAYFORCE_SRC_DIR)/examples/* $(BUILD_DIR)/examples/ 2>/dev/null || true
	$(CC) -I$(SRC_DIR) $(CFLAGS) -o $(DIST_DIR)/$(TARGET)-standalone.js \
		$(ALL_OBJS) \
		-s "EXPORTED_FUNCTIONS=$(EXPORTED_FUNCTIONS)" \
		-s "EXPORTED_RUNTIME_METHODS=$(EXPORTED_RUNTIME_METHODS)" \
		-s ALLOW_MEMORY_GROWTH=1 \
	-s STACK_SIZE=$(WASM_STACK_SIZE) \
		--preload-file $(BUILD_DIR)/examples@/examples \
		-L$(BUILD_DIR) -l$(TARGET)
	@echo "✅ Standalone WASM build complete: $(DIST_DIR)/$(TARGET)-standalone.js"

# ============================================================================
# High-level Build Commands
# ============================================================================

# Full build from GitHub
app: check-emcc pull
	RAYFORCE_SRC_DIR=$(SRC_DIR)/rayforce-repo $(MAKE) wasm
	@echo "🎉 Full build from GitHub complete!"

# Rebuild configured sources without fetching (default: src/rayforce-repo).
# External sources require RAYFORCE_SRC_DIR=/path/to/rayforce explicitly.
dev: wasm
	@echo "🎉 Development build complete!"

# ============================================================================
# Utility Targets
# ============================================================================

# Start a simple HTTP server for testing
serve:
	@echo "🌐 Starting HTTP server at http://localhost:8080"
	@cd $(EXEC_DIR) && python3 -m http.server 8080

# Run tests
test:
	npm test

# ============================================================================
# Clean Targets
# ============================================================================

clean:
	@echo "🧹 Cleaning build artifacts..."
	@rm -rf $(OBJ_DIR) $(DEBUG_OBJ_DIR)
	@rm -rf $(DIST_DIR)
	@rm -rf $(BUILD_DIR)/lib$(TARGET).a
	@echo "✅ Clean complete"

clean-all: clean
	@echo "🧹 Cleaning all generated files..."
	@rm -rf $(BUILD_DIR)
	@rm -rf $(SRC_DIR)/rayforce-repo
	@echo "✅ Full clean complete"

# ============================================================================
# Help & Debug
# ============================================================================

help:
	@echo "RayforceDB WASM Build System"
	@echo ""
	@echo "Source Management:"
	@echo "  make pull          - Clone rayforce from GitHub to src/rayforce-repo"
	@echo ""
	@echo "Build Targets:"
	@echo "  make wasm          - Build optimized WASM module (ES6)"
	@echo "  make wasm-debug    - Build debug version with assertions"
	@echo "  make wasm-stack-check - Release objects linked with stack checks (build/stack-check)"
	@echo "  make wasm-standalone - Build with preloaded examples"
	@echo ""
	@echo "High-level Commands:"
	@echo "  make app           - Full build from GitHub (pull + wasm)"
	@echo "  make dev           - Rebuild configured sources, no fetch or sync"
	@echo ""
	@echo "Utility:"
	@echo "  make serve         - Start HTTP server for testing"
	@echo "  make test          - Run tests"
	@echo "  make clean         - Remove build artifacts"
	@echo "  make clean-all     - Remove all generated files including sources"
	@echo "  make help          - Show this help"
	@echo "  make show-sources  - Debug: show source files"
	@echo "  make show-flags    - Debug: show compiler flags"

# Debug: show what files will be compiled
show-sources:
	@echo "Core source files:"
	@echo $(CORE_SRCS) | tr ' ' '\n'
	@echo ""
	@echo "WASM main:"
	@echo $(WASM_MAIN)
	@echo ""
	@echo "All object files:"
	@echo $(ALL_OBJS) | tr ' ' '\n'

# Debug: show compiler flags
show-flags:
	@echo "WASM_CFLAGS:"
	@echo "  $(WASM_CFLAGS)"
	@echo ""
	@echo "DEBUG_CFLAGS:"
	@echo "  $(DEBUG_CFLAGS)"
	@echo ""
	@echo "WASM_LDFLAGS:"
	@echo "  $(WASM_LDFLAGS)"
	@echo ""
	@echo "RAYFORCE_VERSION: $(RAYFORCE_VERSION)"
	@echo "RAYFORCE_GIT_COMMIT: $(RAYFORCE_GIT_COMMIT)"

.PHONY: default pull check-emcc wasm wasm-debug wasm-stack-check wasm-standalone \
	app dev serve test clean clean-all help show-sources show-flags
