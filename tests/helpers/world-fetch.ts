/** The world's fetch for a test: each address asked, answered by `answer`. */
export async function withFetch<T>(
  answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
  run: (asked: string[]) => Promise<T>
): Promise<T> {
  const real = globalThis.fetch,
    asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input == "string" ? input : input instanceof URL ? input.href : input.url;
    asked.push(url);
    return answer(url, init);
  }) as typeof fetch;
  try {
    return await run(asked);
  } finally {
    globalThis.fetch = real;
  }
}
