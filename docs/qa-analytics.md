# QA navigation classification

The validated CLI navigation branch marks exact owned apex/www URLs with one
`overseer_internal=1` before its RPC. Other URL values and fragments retain their
original bytes. Duplicate/encoded marker keys collapse to one canonical marker.
This is measurement classification, never authentication or a security bypass.

`navigate`/`open` checks the selected session's current Agent Window and pins the
owned tab. Unknown scope fails with `qa_scope_unverified`. Confirmed borrowed tabs
retain unchanged URL bytes but are also pinned by tab ID: a selection change
between the scope snapshot and final RPC must not reroute an unmarked URL to an
owned tab. `tabs create` uses the existing Agent Window contract. Batch
navigation requires an explicit target after a scope-changing action. Help,
version, invalid arguments and unrelated opaque values remain read-only.

Explicit HTTP(S) navigation with parser-ambiguous syntax is refused locally with
`qa_scope_unverified` before any RPC. This conservative gate also refuses such
syntax on unowned hosts: encoded/non-ASCII hostnames, ASCII control/space bytes,
backslashes and noncanonical scheme/slash forms. It does not normalize outgoing
URL bytes; canonical unowned URLs and percent-encoded credential/query/fragment
values remain untouched. Opaque values in non-navigation commands are not gated.

The generic RPC API is unchanged. Site guards and owned browser contexts must
preserve classification through redirects and page-generated navigation. The
CLI cannot prove arbitrary history/popup ownership atomically; do not describe
this URL preparation as a universal network sandbox. Existing native permission
and session guards remain authoritative.

## Installation

The policy is compiled into the `overseer-browser` binary (`clack/src/qa.cl`),
so every installer ships it with the CLI. Use the installer to update the
complete runtime.

## Verification

`sh scripts/test.sh` runs the Clack tests, which exercise CLI parsing and the
native host against a stand-in extension. They do not start a real browser and do
not verify a published runtime or grant release approval.
