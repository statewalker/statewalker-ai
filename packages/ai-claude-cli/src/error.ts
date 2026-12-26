/** A refusal, as OpenAI's clients read it. */
export class RequestError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(message: string, status = 400, type = "invalid_request_error") {
    super(message);
    this.status = status;
    this.type = type;
  }
}
