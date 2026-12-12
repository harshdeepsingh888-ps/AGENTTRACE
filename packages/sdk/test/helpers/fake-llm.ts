/**
 * Stand-ins for the openai and @anthropic-ai/sdk clients, shaped like the
 * real ones where it matters to the wrappers: create() is a prototype
 * method of a resource object, it returns an APIPromise (a Promise
 * subclass that parses the response lazily, once, and has withResponse()
 * and asResponse()), and a streamed response is a Stream object with its
 * own Symbol.asyncIterator method and an AbortController.
 */

export class FakeAPIError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class BadRequestError extends FakeAPIError {
  constructor(message: string) {
    super(400, message);
  }
}

export interface FakeHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export class FakeAPIPromise<T> extends Promise<T> {
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  parseCount = 0;
  private parsed: Promise<T> | undefined;

  constructor(
    private readonly responsePromise: Promise<FakeHttpResponse>,
    private readonly parseResponse: (response: FakeHttpResponse) => T,
  ) {
    // Like the real APIPromise: the Promise itself is a placeholder, and
    // then() goes through parse().
    super((resolve) => {
      resolve(null as T);
    });
  }

  private parse(): Promise<T> {
    if (this.parsed === undefined) {
      this.parsed = this.responsePromise.then((response) => {
        this.parseCount += 1;
        return this.parseResponse(response);
      });
    }
    return this.parsed;
  }

  asResponse(): Promise<FakeHttpResponse> {
    return this.responsePromise;
  }

  async withResponse(): Promise<{ data: T; response: FakeHttpResponse }> {
    const [data, response] = await Promise.all([this.parse(), this.asResponse()]);
    return { data, response };
  }

  override then<R1 = T, R2 = never>(
    onfulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.parse().then(onfulfilled, onrejected);
  }

  override catch<R = never>(
    onrejected?: ((reason: unknown) => R | PromiseLike<R>) | null,
  ): Promise<T | R> {
    return this.parse().catch(onrejected);
  }

  override finally(onfinally?: (() => void) | null): Promise<T> {
    return this.parse().finally(onfinally);
  }
}

/** A streamed response: items are yielded in order; an Error item is thrown there. */
export class FakeStream<T> implements AsyncIterable<T> {
  readonly controller = new AbortController();
  /** The underlying iterator finished or was closed (its finally ran). */
  closed = false;

  constructor(private readonly items: ReadonlyArray<T | Error>) {}

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    try {
      for (const item of this.items) {
        await Promise.resolve();
        if (item instanceof Error) {
          throw item;
        }
        yield item;
      }
    } finally {
      this.closed = true;
    }
  }
}

/** What the fake server answers for a request: a body, a stream, or an API error. */
export type Responder = (params: Record<string, unknown>) => unknown;

export interface RecordedCall {
  params: unknown;
  options: unknown;
  returned: FakeAPIPromise<unknown>;
}

export class FakeResource {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly respond: Responder) {}

  create(params: Record<string, unknown>, options?: Record<string, unknown>): FakeAPIPromise<unknown> {
    const responsePromise = Promise.resolve().then((): FakeHttpResponse => {
      const answer = this.respond(params);
      if (answer instanceof Error) {
        throw answer;
      }
      return { status: 200, headers: { "x-request-id": "req_123" }, body: answer };
    });
    const promise = new FakeAPIPromise(responsePromise, (response) => response.body);
    this.calls.push({ params, options, returned: promise });
    return promise;
  }
}

export function createFakeOpenAI(respond: Responder) {
  const completions = new FakeResource(respond);
  return { client: { chat: { completions } }, completions };
}

export function createFakeAnthropic(respond: Responder) {
  const messages = new FakeResource(respond);
  return { client: { messages }, messages };
}
