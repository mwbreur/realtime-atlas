# Contributing

Thanks for looking at Realtime Atlas. It is a hobbyist project that aims for
professional quality: honest telemetry, fail-closed defaults, and changes
verified by the test suites.

## Ground rules

- **Zero dependencies.** The bridge and page use only the Node.js standard
  library (Node 18+). Please do not add npm packages or a build step.
- **Honesty policy.** Anything an engine does not export is labelled as such
  in the UI — never fabricate telemetry, identities, or zeros. Engine
  identity comes from positive evidence only.
- **Privacy contract.** With `REALTIME_KEY` set, private REST routes and
  private SSE event types stay gated; anonymous clients see public types
  only. Changes here need a test proving the gate still holds.
- **Wire format.** `docs/telemetry-contract.md` is normative; update it in
  the same PR when the emitted/accepted shapes change.

## Development

No live engine is needed — the suites use a dead upstream and a mock engine:

```bash
bash tests/smoke.sh   # privacy gates, fail-closed bind, liveness/readiness, caching
bash tests/e2e.sh     # mock-engine end-to-end: streaming, SSE privacy, recording
bash scripts/package.sh
```

Both suites are parallel-safe locally; CI runs them on Node 18/20/22.
`BRIDGE_PORT` can be preset to pin the smoke suite's ports.

## Pull requests

- Work on a short-lived branch; open the PR against `main`.
- Keep it focused; say what changed, why, and how it was verified. State
  honestly what was not tested (e.g. "not run against a real llama.cpp").
- User-visible changes get a short entry under `## [Unreleased]` in
  `CHANGELOG.md` in the same PR. Version bumps: update `VERSION` and rename
  the Unreleased section to the new version together — the bridge and test
  suites read `VERSION`, and a smoke-suite guard fails CI if the changelog's
  top versioned entry disagrees.
- Never commit real keys or private host details.

## Questions, and how fast things move

Setup questions, ideas and "show your setup" belong in
[Discussions](https://github.com/mwbreur/realtime-atlas/discussions);
reproducible bugs and concrete proposals belong in issues. This is a hobby
project maintained in spare time, so review can take a while — a friendly
ping on a quiet PR after a week or two is fine, and small focused PRs are
much easier to review than large ones. Everyone taking part is expected to
follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security issues

Do not open a public issue — see [`SECURITY.md`](SECURITY.md).

## License

Contributions are accepted under the project's [MIT](LICENSE) license.
