/**
 * Screens under test never reach a real server: a request without a prepared answer fails at once
 * and names itself. Otherwise it would go to whatever happens to run on the test page's address.
 */
globalThis.fetch = async (input, init) =>
  Response.json(
    { error: `No answer prepared for ${init?.method ?? "GET"} ${input}`, code: "NOT_PREPARED" },
    { status: 501 },
  );
