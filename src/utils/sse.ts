export interface SseFrame {
  readonly event?: string
  readonly data: string
}

/**
 * Parses a standard Server-Sent Events (SSE) byte stream into frames.
 */
export async function* parseSseStream(body: ReadableStream<Uint8Array>): AsyncIterable<SseFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')

      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const rawFrame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')

        let event: string | undefined
        const dataLines: string[] = []
        for (const line of rawFrame.split('\n')) {
          if (line.startsWith('event:')) {
            event = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
        if (dataLines.length > 0) {
          yield {
            ...(event !== undefined ? { event } : {}),
            data: dataLines.join('\n'),
          }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}
