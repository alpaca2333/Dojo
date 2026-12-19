import { memo, useSyncExternalStore } from 'react';
import {
  getWasmBuildInfo,
  subscribeWasmBuildInfo,
  type WasmBuildMode,
} from '../../engine/runtime/WasmRuntimeKernel';
import { RichTooltip } from './RichTooltip';

const MODE_META: Record<
  WasmBuildMode,
  { label: string; title: string; toneClass: string }
> = {
  release: {
    label: 'WASM RELEASE',
    title: 'WASM Release Build',
    toneClass: 'green',
  },
  dev: {
    label: 'WASM DEV',
    title: 'WASM Dev Build (Unoptimized)',
    toneClass: 'orange',
  },
  trace: {
    label: 'WASM TRACE',
    title: 'WASM Release + Bevy Perf Trace',
    toneClass: 'purple',
  },
  profile: {
    label: 'WASM PROFILE',
    title: 'WASM Profiling + Symbols',
    toneClass: 'blue',
  },
  'dev-trace': {
    label: 'WASM DEV·TRACE',
    title: 'WASM Dev + Bevy Perf Trace',
    toneClass: 'orange',
  },
  loading: {
    label: 'WASM …',
    title: 'Loading WASM Kernel',
    toneClass: '',
  },
  unknown: {
    label: 'WASM',
    title: 'WASM Build (Legacy)',
    toneClass: '',
  },
};

export const WasmBuildBadge = memo(function WasmBuildBadge() {
  const info = useSyncExternalStore(subscribeWasmBuildInfo, getWasmBuildInfo);
  const meta = MODE_META[info.mode];
  const sizeText =
    info.sizeBytes !== null ? `${(info.sizeBytes / 1048576).toFixed(1)} MB` : '—';
  const details =
    info.mode === 'loading'
      ? 'Initializing Rust/Bevy WebGPU WASM runtime…'
      : `Profile: ${info.profile} · Size: ${sizeText} · perf-trace: ${info.perfTrace ? 'on' : 'off'} · simd128: ${info.simd128 ? 'on' : 'off'}\nSwitch: npm run build:wasm | build:wasm:release | build:wasm:trace`;

  return (
    <RichTooltip
      meta={{
        title: meta.title,
        fieldPath: info.version ? `dojo-web v${info.version}` : 'crates/dojo-web',
        description: details,
      }}
    >
      <span
        className={`dojo-pill-badge${meta.toneClass ? ` ${meta.toneClass}` : ''}`}
        data-wasm-mode={info.mode}
        style={{ cursor: 'default', letterSpacing: '0.03em' }}
      >
        {meta.label}
      </span>
    </RichTooltip>
  );
});
