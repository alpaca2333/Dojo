#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>

#ifdef __ANDROID__
#include <android/log.h>
#define DOJO_V8_LOGI(...) __android_log_print(ANDROID_LOG_INFO, "DojoV8", __VA_ARGS__)
#define DOJO_V8_LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "DojoV8", __VA_ARGS__)
#else
#define DOJO_V8_LOGI(...) ((void)0)
#define DOJO_V8_LOGE(...) ((void)0)
#endif

#include "libplatform/libplatform.h"
#include "v8.h"

extern "C" {

typedef int (*DojoHasPhysicsFn)(void* user_data);
typedef void (*DojoPhysicsQueryFn)(
    void* user_data,
    const char* req_json,
    size_t req_len,
    char** out_json,
    size_t* out_len);
typedef void (*DojoBonePoseQueryFn)(
    void* user_data,
    const char* entity_id,
    size_t entity_len,
    const char* bone_name,
    size_t bone_len,
    float ox,
    float oy,
    float oz,
    int has_offset,
    char** out_json,
    size_t* out_len);
typedef void (*DojoFreeRustBufFn)(char* ptr, size_t len);

struct DojoV8HostCallbacks {
  DojoHasPhysicsFn has_physics;
  DojoPhysicsQueryFn physics_query;
  DojoBonePoseQueryFn bone_pose_query;
  DojoFreeRustBufFn free_rust_buf;
};

struct DojoV8Vm {
  std::unique_ptr<v8::ArrayBuffer::Allocator> allocator;
  v8::Isolate* isolate = nullptr;
  v8::Global<v8::Context> context;
  v8::Global<v8::Object> host_obj;
  v8::Global<v8::Function> fn_mount;
  v8::Global<v8::Function> fn_start_all;
  v8::Global<v8::Function> fn_fixed_update;
  v8::Global<v8::Function> fn_update;
  v8::Global<v8::Function> fn_dispose;
  DojoV8HostCallbacks callbacks{};
  void* user_data = nullptr;
  bool disposed = false;
};

}  // extern "C"

namespace {

std::once_flag g_v8_init_flag;
std::unique_ptr<v8::Platform> g_v8_platform;
v8::StartupData g_v8_snapshot{nullptr, 0};
char* g_v8_snapshot_buf = nullptr;

char* dup_string(const char* data, size_t len, size_t* out_len = nullptr) {
  char* buf = static_cast<char*>(std::malloc(len + 1));
  if (!buf) {
    if (out_len) *out_len = 0;
    return nullptr;
  }
  if (len > 0 && data) {
    std::memcpy(buf, data, len);
  }
  buf[len] = '\0';
  if (out_len) *out_len = len;
  return buf;
}

void set_error(char** err_out, const std::string& msg) {
  if (!err_out) return;
  *err_out = dup_string(msg.data(), msg.size());
}

std::string format_exception(v8::Isolate* isolate, v8::TryCatch& tc) {
  v8::HandleScope hs(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  v8::Local<v8::Value> stack;
  if (!ctx.IsEmpty() && tc.StackTrace(ctx).ToLocal(&stack) && stack->IsString()) {
    v8::String::Utf8Value utf8(isolate, stack);
    if (*utf8) return std::string(*utf8, static_cast<size_t>(utf8.length()));
  }
  v8::String::Utf8Value exc(isolate, tc.Exception());
  if (*exc) return std::string(*exc, static_cast<size_t>(exc.length()));
  return "Unknown V8 exception";
}

v8::Local<v8::String> make_v8_string(v8::Isolate* isolate, const char* data, size_t len) {
  v8::Local<v8::String> out;
  if (v8::String::NewFromUtf8(
          isolate,
          data ? data : "",
          v8::NewStringType::kNormal,
          static_cast<int>(len))
          .ToLocal(&out)) {
    return out;
  }
  return v8::String::Empty(isolate);
}

void cb_has_physics(const v8::FunctionCallbackInfo<v8::Value>& info) {
  v8::Isolate* isolate = info.GetIsolate();
  auto* vm = static_cast<DojoV8Vm*>(info.Data().As<v8::External>()->Value());
  bool has = vm && vm->callbacks.has_physics && (vm->callbacks.has_physics(vm->user_data) != 0);
  info.GetReturnValue().Set(v8::Boolean::New(isolate, has));
}

void cb_physics_query(const v8::FunctionCallbackInfo<v8::Value>& info) {
  v8::Isolate* isolate = info.GetIsolate();
  auto* vm = static_cast<DojoV8Vm*>(info.Data().As<v8::External>()->Value());
  if (!vm || !vm->callbacks.physics_query || info.Length() < 1) {
    info.GetReturnValue().Set(make_v8_string(isolate, "{}", 2));
    return;
  }
  v8::String::Utf8Value req_utf8(isolate, info[0]);
  const char* req_ptr = *req_utf8 ? *req_utf8 : "{}";
  size_t req_len = *req_utf8 ? static_cast<size_t>(req_utf8.length()) : 2;
  char* out_ptr = nullptr;
  size_t out_len = 0;
  vm->callbacks.physics_query(vm->user_data, req_ptr, req_len, &out_ptr, &out_len);
  if (out_ptr) {
    info.GetReturnValue().Set(make_v8_string(isolate, out_ptr, out_len));
    if (vm->callbacks.free_rust_buf) {
      vm->callbacks.free_rust_buf(out_ptr, out_len);
    }
  } else {
    info.GetReturnValue().Set(make_v8_string(isolate, "{}", 2));
  }
}

void cb_bone_pose_query(const v8::FunctionCallbackInfo<v8::Value>& info) {
  v8::Isolate* isolate = info.GetIsolate();
  auto* vm = static_cast<DojoV8Vm*>(info.Data().As<v8::External>()->Value());
  if (!vm || !vm->callbacks.bone_pose_query || info.Length() < 2) {
    info.GetReturnValue().SetNull();
    return;
  }
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  v8::String::Utf8Value eid_utf8(isolate, info[0]);
  v8::String::Utf8Value bone_utf8(isolate, info[1]);
  const char* eid_ptr = *eid_utf8 ? *eid_utf8 : "";
  size_t eid_len = *eid_utf8 ? static_cast<size_t>(eid_utf8.length()) : 0;
  const char* bone_ptr = *bone_utf8 ? *bone_utf8 : "";
  size_t bone_len = *bone_utf8 ? static_cast<size_t>(bone_utf8.length()) : 0;

  float ox = 0.0f;
  float oy = 0.0f;
  float oz = 0.0f;
  int has_offset = 0;
  if (info.Length() >= 6) {
    has_offset = info[5]->BooleanValue(isolate) ? 1 : 0;
    if (has_offset) {
      double vx = 0.0, vy = 0.0, vz = 0.0;
      if (info[2]->NumberValue(ctx).To(&vx)) ox = static_cast<float>(vx);
      if (info[3]->NumberValue(ctx).To(&vy)) oy = static_cast<float>(vy);
      if (info[4]->NumberValue(ctx).To(&vz)) oz = static_cast<float>(vz);
    }
  }

  char* out_ptr = nullptr;
  size_t out_len = 0;
  vm->callbacks.bone_pose_query(
      vm->user_data,
      eid_ptr,
      eid_len,
      bone_ptr,
      bone_len,
      ox,
      oy,
      oz,
      has_offset,
      &out_ptr,
      &out_len);
  if (out_ptr) {
    info.GetReturnValue().Set(make_v8_string(isolate, out_ptr, out_len));
    if (vm->callbacks.free_rust_buf) {
      vm->callbacks.free_rust_buf(out_ptr, out_len);
    }
  } else {
    info.GetReturnValue().SetNull();
  }
}

bool cache_host_function(
    v8::Isolate* isolate,
    v8::Local<v8::Context> ctx,
    v8::Local<v8::Object> host_obj,
    const char* name,
    v8::Global<v8::Function>* out,
    char** err_out) {
  v8::Local<v8::String> key = make_v8_string(isolate, name, std::strlen(name));
  v8::Local<v8::Value> val;
  if (!host_obj->Get(ctx, key).ToLocal(&val) || !val->IsFunction()) {
    set_error(err_out, std::string("Missing globalThis.__dojoHost.") + name);
    return false;
  }
  out->Reset(isolate, val.As<v8::Function>());
  return true;
}

int eval_script(
    DojoV8Vm* vm,
    const char* code,
    size_t len,
    const char* origin_name,
    char** err_out) {
  v8::Locker locker(vm->isolate);
  v8::Isolate::Scope isolate_scope(vm->isolate);
  v8::HandleScope handle_scope(vm->isolate);
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::Context::Scope ctx_scope(ctx);
  v8::TryCatch tc(vm->isolate);

  v8::Local<v8::String> src = make_v8_string(vm->isolate, code, len);
  v8::ScriptOrigin origin(
      vm->isolate,
      make_v8_string(vm->isolate, origin_name, std::strlen(origin_name)));
  v8::Local<v8::Script> script;
  if (!v8::Script::Compile(ctx, src, &origin).ToLocal(&script)) {
    std::string msg = format_exception(vm->isolate, tc);
    DOJO_V8_LOGE("Compile error in %s: %s", origin_name, msg.c_str());
    set_error(err_out, msg);
    return -1;
  }
  v8::Local<v8::Value> res;
  if (!script->Run(ctx).ToLocal(&res)) {
    std::string msg = format_exception(vm->isolate, tc);
    DOJO_V8_LOGE("Runtime error in %s: %s", origin_name, msg.c_str());
    set_error(err_out, msg);
    return -2;
  }
  return 0;
}

int call_cached_json(
    DojoV8Vm* vm,
    const v8::Global<v8::Function>& fn_global,
    int argc,
    v8::Local<v8::Value>* argv,
    char** out_json,
    size_t* out_len,
    char** err_out) {
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::TryCatch tc(vm->isolate);
  v8::Local<v8::Function> fn = fn_global.Get(vm->isolate);
  v8::Local<v8::Object> recv = vm->host_obj.Get(vm->isolate);

  v8::Local<v8::Value> result;
  if (!fn->Call(ctx, recv, argc, argv).ToLocal(&result)) {
    std::string msg = format_exception(vm->isolate, tc);
    DOJO_V8_LOGE("Host call exception: %s", msg.c_str());
    set_error(err_out, msg);
    return -1;
  }
  if (out_json) {
    v8::String::Utf8Value utf8(vm->isolate, result);
    if (*utf8) {
      *out_json = dup_string(*utf8, static_cast<size_t>(utf8.length()), out_len);
    } else {
      *out_json = dup_string("[]", 2, out_len);
    }
  }
  return 0;
}

}  // namespace

extern "C" {

void dojo_v8_free_string(char* ptr) {
  if (ptr) std::free(ptr);
}

void dojo_v8_init_once(const uint8_t* snapshot_ptr, size_t snapshot_len) {
  std::call_once(g_v8_init_flag, [snapshot_ptr, snapshot_len]() {
    g_v8_platform = v8::platform::NewDefaultPlatform();
    v8::V8::InitializePlatform(g_v8_platform.get());
    if (snapshot_ptr && snapshot_len > 0) {
      g_v8_snapshot_buf = static_cast<char*>(std::malloc(snapshot_len));
      if (g_v8_snapshot_buf) {
        std::memcpy(g_v8_snapshot_buf, snapshot_ptr, snapshot_len);
        g_v8_snapshot.data = g_v8_snapshot_buf;
        g_v8_snapshot.raw_size = static_cast<int>(snapshot_len);
        v8::V8::SetSnapshotDataBlob(&g_v8_snapshot);
      }
    }
    v8::V8::Initialize();
    DOJO_V8_LOGI("V8 JIT initialized (snapshot=%zu bytes)", snapshot_len);
  });
}

DojoV8Vm* dojo_v8_vm_create(
    const char* host_js,
    size_t host_js_len,
    DojoV8HostCallbacks callbacks,
    void* user_data,
    char** err_out) {
  auto vm = std::make_unique<DojoV8Vm>();
  vm->callbacks = callbacks;
  vm->user_data = user_data;
  vm->allocator.reset(v8::ArrayBuffer::Allocator::NewDefaultAllocator());

  v8::Isolate::CreateParams create_params;
  create_params.array_buffer_allocator = vm->allocator.get();
  vm->isolate = v8::Isolate::New(create_params);
  if (!vm->isolate) {
    set_error(err_out, "v8::Isolate::New returned null");
    return nullptr;
  }

  {
    v8::Locker locker(vm->isolate);
    v8::Isolate::Scope isolate_scope(vm->isolate);
    v8::HandleScope handle_scope(vm->isolate);

    v8::Local<v8::ObjectTemplate> global_tmpl = v8::ObjectTemplate::New(vm->isolate);
    v8::Local<v8::External> ext = v8::External::New(vm->isolate, vm.get());
    global_tmpl->Set(
        make_v8_string(vm->isolate, "__dojoHasPhysics", 16),
        v8::FunctionTemplate::New(vm->isolate, cb_has_physics, ext));
    global_tmpl->Set(
        make_v8_string(vm->isolate, "__dojoPhysicsQuery", 18),
        v8::FunctionTemplate::New(vm->isolate, cb_physics_query, ext));
    global_tmpl->Set(
        make_v8_string(vm->isolate, "__dojoBonePoseQuery", 19),
        v8::FunctionTemplate::New(vm->isolate, cb_bone_pose_query, ext));

    v8::Local<v8::Context> ctx = v8::Context::New(vm->isolate, nullptr, global_tmpl);
    vm->context.Reset(vm->isolate, ctx);
  }

  if (eval_script(vm.get(), host_js, host_js_len, "<dojo-host>", err_out) != 0) {
    vm->context.Reset();
    vm->isolate->Dispose();
    vm->isolate = nullptr;
    return nullptr;
  }

  {
    v8::Locker locker(vm->isolate);
    v8::Isolate::Scope isolate_scope(vm->isolate);
    v8::HandleScope handle_scope(vm->isolate);
    v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
    v8::Context::Scope ctx_scope(ctx);

    v8::Local<v8::Value> host_val;
    if (!ctx->Global()
             ->Get(ctx, make_v8_string(vm->isolate, "__dojoHost", 10))
             .ToLocal(&host_val) ||
        !host_val->IsObject()) {
      set_error(err_out, "globalThis.__dojoHost not initialized");
      vm->context.Reset();
      vm->isolate->Dispose();
      vm->isolate = nullptr;
      return nullptr;
    }
    v8::Local<v8::Object> host_obj = host_val.As<v8::Object>();
    vm->host_obj.Reset(vm->isolate, host_obj);

    if (!cache_host_function(vm->isolate, ctx, host_obj, "mount", &vm->fn_mount, err_out) ||
        !cache_host_function(vm->isolate, ctx, host_obj, "startAll", &vm->fn_start_all, err_out) ||
        !cache_host_function(
            vm->isolate, ctx, host_obj, "fixedUpdate", &vm->fn_fixed_update, err_out) ||
        !cache_host_function(vm->isolate, ctx, host_obj, "update", &vm->fn_update, err_out) ||
        !cache_host_function(vm->isolate, ctx, host_obj, "dispose", &vm->fn_dispose, err_out)) {
      vm->fn_mount.Reset();
      vm->fn_start_all.Reset();
      vm->fn_fixed_update.Reset();
      vm->fn_update.Reset();
      vm->fn_dispose.Reset();
      vm->host_obj.Reset();
      vm->context.Reset();
      vm->isolate->Dispose();
      vm->isolate = nullptr;
      return nullptr;
    }
  }

  return vm.release();
}

int dojo_v8_vm_load_bundle(DojoV8Vm* vm, const char* code, size_t len, char** err_out) {
  if (!vm || !vm->isolate) {
    set_error(err_out, "V8 VM is null");
    return -1;
  }
  return eval_script(vm, code, len, "<script-bundle>", err_out);
}

int dojo_v8_vm_mount(
    DojoV8Vm* vm,
    const char* entities_json,
    size_t entities_len,
    const char* mounts_json,
    size_t mounts_len,
    char** err_out) {
  if (!vm || !vm->isolate) return -1;
  v8::Locker locker(vm->isolate);
  v8::Isolate::Scope isolate_scope(vm->isolate);
  v8::HandleScope handle_scope(vm->isolate);
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::Context::Scope ctx_scope(ctx);

  v8::Local<v8::Value> argv[2] = {
      make_v8_string(vm->isolate, entities_json, entities_len),
      make_v8_string(vm->isolate, mounts_json, mounts_len),
  };
  return call_cached_json(vm, vm->fn_mount, 2, argv, nullptr, nullptr, err_out);
}

int dojo_v8_vm_start_all(DojoV8Vm* vm, char** out_json, size_t* out_len, char** err_out) {
  if (!vm || !vm->isolate) return -1;
  v8::Locker locker(vm->isolate);
  v8::Isolate::Scope isolate_scope(vm->isolate);
  v8::HandleScope handle_scope(vm->isolate);
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::Context::Scope ctx_scope(ctx);

  return call_cached_json(vm, vm->fn_start_all, 0, nullptr, out_json, out_len, err_out);
}

int dojo_v8_vm_fixed_update(
    DojoV8Vm* vm,
    double dt,
    double elapsed,
    const char* entities_json,
    size_t entities_len,
    const char* input_json,
    size_t input_len,
    const char* triggers_json,
    size_t triggers_len,
    char** out_json,
    size_t* out_len,
    char** err_out) {
  if (!vm || !vm->isolate) return -1;
  v8::Locker locker(vm->isolate);
  v8::Isolate::Scope isolate_scope(vm->isolate);
  v8::HandleScope handle_scope(vm->isolate);
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::Context::Scope ctx_scope(ctx);

  v8::Local<v8::Value> argv[5] = {
      v8::Number::New(vm->isolate, dt),
      v8::Number::New(vm->isolate, elapsed),
      make_v8_string(vm->isolate, entities_json, entities_len),
      make_v8_string(vm->isolate, input_json, input_len),
      make_v8_string(vm->isolate, triggers_json, triggers_len),
  };
  return call_cached_json(vm, vm->fn_fixed_update, 5, argv, out_json, out_len, err_out);
}

int dojo_v8_vm_update(
    DojoV8Vm* vm,
    double dt,
    double elapsed,
    const char* entities_json,
    size_t entities_len,
    const char* input_json,
    size_t input_len,
    char** out_json,
    size_t* out_len,
    char** err_out) {
  if (!vm || !vm->isolate) return -1;
  v8::Locker locker(vm->isolate);
  v8::Isolate::Scope isolate_scope(vm->isolate);
  v8::HandleScope handle_scope(vm->isolate);
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::Context::Scope ctx_scope(ctx);

  v8::Local<v8::Value> argv[4] = {
      v8::Number::New(vm->isolate, dt),
      v8::Number::New(vm->isolate, elapsed),
      make_v8_string(vm->isolate, entities_json, entities_len),
      make_v8_string(vm->isolate, input_json, input_len),
  };
  return call_cached_json(vm, vm->fn_update, 4, argv, out_json, out_len, err_out);
}

void dojo_v8_vm_dispose(DojoV8Vm* vm) {
  if (!vm || !vm->isolate || vm->disposed) return;
  vm->disposed = true;
  v8::Locker locker(vm->isolate);
  v8::Isolate::Scope isolate_scope(vm->isolate);
  v8::HandleScope handle_scope(vm->isolate);
  v8::Local<v8::Context> ctx = vm->context.Get(vm->isolate);
  v8::Context::Scope ctx_scope(ctx);
  (void)call_cached_json(vm, vm->fn_dispose, 0, nullptr, nullptr, nullptr, nullptr);
}

void dojo_v8_vm_destroy(DojoV8Vm* vm) {
  if (!vm) return;
  if (vm->isolate) {
    dojo_v8_vm_dispose(vm);
    {
      v8::Locker locker(vm->isolate);
      v8::Isolate::Scope isolate_scope(vm->isolate);
      vm->fn_mount.Reset();
      vm->fn_start_all.Reset();
      vm->fn_fixed_update.Reset();
      vm->fn_update.Reset();
      vm->fn_dispose.Reset();
      vm->host_obj.Reset();
      vm->context.Reset();
    }
    vm->isolate->Dispose();
    vm->isolate = nullptr;
  }
  delete vm;
}

}  // extern "C"
