# Contributing

Thanks for improving Achiote.

## Development setup

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Use `npm ci` for reproducible installs from `package-lock.json`.

## Quality bar

Before opening a pull request, run:

```bash
npm run typecheck
npm run build
npm test
npm audit --audit-level=moderate
npm run package:smoke
npm run pack:check
```

## Design principles

- Be honest about deterministic bundled data versus host-model inference.
- Preserve cultural specificity: prefer regional variants and uncertainty over broad flattening.
- Keep user memories private; do not add network providers without explicit privacy documentation.
- Add tests before changing behavior.
- Keep package contents intentional; never publish `.omx/`, `.omc/`, cache DBs, or transcripts.

## Commit messages

Use decision-oriented commit messages. Include what was tested and any known gaps.

<!-- EMPOWER_ORCHESTRATOR:START -->
## Agent-law contribution rule

This repository follows the Empower Orchestrator law in `docs/agent-law/empower-orchestrator.md`.

If a change exposes a repeated task or repeated agent failure, contributors and agents should either ship the smallest durable prevention artifact or explain why this PR is intentionally one-off.

Automation and durable system changes require the scale/severity/reversibility/predictability blast-radius check before dispatch.
<!-- EMPOWER_ORCHESTRATOR:END -->

## Contribution terms

By submitting content to this project — in an issue, a pull request, or any other channel — you agree:

1. **Licence.** You grant Kyanite Labs and everyone who receives this software a perpetual, worldwide, royalty-free, irrevocable licence to use, reproduce, modify, adapt, publish, distribute, sublicense and otherwise deal in your content as part of the software and its documentation, under this repository's licence. This includes any patent rights you own or control that are necessarily infringed by your content as part of the software. You keep copyright in what you submit; no signature is required.
2. **Certification.** You certify that your submission complies with the Developer Certificate of Origin version 1.1 (https://developercertificate.org): you created it or have the right to submit it under this licence, and any third-party material in it is available under a compatible licence. A human must make this certification — do not add a `Signed-off-by` line on behalf of anyone else or of an AI tool. Where this repository runs a DCO check, each commit in a pull request carries a `Signed-off-by:` trailer (`git commit -s`).
3. **AI-assisted content.** Content produced with AI tools is welcome under the same terms. You are responsible for reviewing it, for ensuring the tool's terms of use do not conflict with this licence, and for the certification above.
