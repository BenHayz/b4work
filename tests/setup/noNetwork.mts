/**
 * Screens under test never reach a real server or the internet:
 * - A fetch request without a prepared answer fails at once and names itself.
 * - Happy DOM frame/child-page navigations (such as clicking an `<a href="https://example.com">`
 *   link in a unit test) are disabled so no real HTTP request ever leaves the machine.
 */
globalThis.fetch = async (input, init) =>
  Response.json(
    { error: `No answer prepared for ${init?.method ?? "GET"} ${input}`, code: "NOT_PREPARED" },
    { status: 501 },
  );

const happyDom = (
  globalThis as {
    happyDOM?: {
      settings?: {
        navigation?: {
          disableMainFrameNavigation: boolean;
          disableChildPageNavigation: boolean;
        };
      };
    };
  }
).happyDOM;

if (happyDom?.settings?.navigation) {
  happyDom.settings.navigation.disableMainFrameNavigation = true;
  happyDom.settings.navigation.disableChildPageNavigation = true;
}
