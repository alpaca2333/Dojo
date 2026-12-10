/** Capability preflight only: never creates a second GPUDevice or configures a canvas. */
export interface WebGpuAdapterProvider {
  requestAdapter(options: { powerPreference: 'high-performance' }): Promise<unknown | null>;
}

export async function checkWebGpuSupport(
  secureContext: boolean,
  gpu: WebGpuAdapterProvider | undefined,
  timeoutMs = 10_000,
): Promise<void> {
  if (!secureContext) {
    throw new Error('WebGPU requires a secure context (HTTPS or localhost).');
  }
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    throw new Error('WebGPU is not available in this browser. Check the browser/OS version and WebGPU support; on iPad, changing browser apps may still use the same system engine.');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const adapter = await Promise.race([
      Promise.resolve().then(() => gpu.requestAdapter({ powerPreference: 'high-performance' })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('WebGPU adapter initialization timed out. The browser has not provided a usable GPU adapter.')), timeoutMs);
      }),
    ]);
    if (!adapter) {
      throw new Error('WebGPU is present, but the browser returned no usable GPU adapter.');
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
