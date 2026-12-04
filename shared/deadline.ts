/** Bounds caller latency. Underlying repeat-safe/read-only work may finish later. */
export async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("dependency deadline")), milliseconds); })]);
  } finally { if (timer) clearTimeout(timer); }
}
