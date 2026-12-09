# Testing

- **Default to feature tests through the whole app.** Build the app with `buildApp(deps)` and call it with `app.inject(...)`.
- **Never mock the clock.** Inject `TestClock` (`server/src/clock.ts`) and advance it. No `sleep` or wall-clock waits.
- **External I/O gets fakes at the network boundary, not mocks of our own modules:**
  - **Lutron:** a fake LEAP bridge that speaks the real protocol over TLS in-process, so the client code under test is the production code.
  - **Weather:** recorded NWS and Open-Meteo responses under `server/test/fixtures/`, served by a local HTTP server or an injected `fetch`. Record real responses; don't hand-write them from memory.
- **Unit tests** are for pure logic with many edge cases: the `decide` function, unit conversion, config parsing.
- **Never touch the real bridge in tests.** Anything that talks to real hardware is a CLI command a person runs on purpose.
