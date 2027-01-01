#!/usr/bin/env bash
# Runs crapify on the change of a pull request. Inputs arrive as environment variables, never as code.
set -euo pipefail

MARK='<!-- crapify -->'
out=$(mktemp -d)
read -ra crapify <<<"${CRAPIFY_COMMAND:-npx --yes crapifyme@$VERSION}"

if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)'; then
	echo "::error::crapify needs Node 22.12 or newer. Add actions/setup-node before this step."
	exit 2
fi

# A pull request is checked out as a merge commit whose first parent is the base branch.
base=$BASE
if [[ -z $base && -n $PR_BASE ]]; then
	if ! git rev-parse -q --verify 'HEAD^1' >/dev/null; then
		git fetch -q --no-tags --depth=2 origin "$(git rev-parse HEAD)"
	fi
	if git rev-parse -q --verify 'HEAD^2' >/dev/null; then
		base='HEAD^1'
	else
		git cat-file -e "$PR_BASE^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$PR_BASE"
		base=$PR_BASE
	fi
fi

args=(--json --bugs "$BUGS" --budget "$BUDGET" --fail-under "$FAIL_UNDER")
[[ -n $base ]] && args+=(--base "$base")
[[ -n $TEST ]] && args+=(--test "$TEST")
[[ -n $SETUP ]] && args+=(--setup "$SETUP")
while IFS= read -r path; do
	[[ -n $path ]] && args+=(--copy "$path")
done <<<"$COPY"

code=0
CRAPIFY_PROGRESS=1 "${crapify[@]}" "${args[@]}" >"$out/report.json" || code=$?
if [[ $code == 3 ]]; then
	echo "::notice::crapify found no JavaScript, TypeScript or Python code to break in this change"
	printf 'planted=0\nmissed=0\nscore=\n' >>"$GITHUB_OUTPUT"
	exit 0
fi
[[ $code -le 1 ]] || exit "$code"

jq -r '.summary | "planted=\(.planted)\nmissed=\(.missed)\nscore=\(.score // "")"' "$out/report.json" >>"$GITHUB_OUTPUT"
missed=$(jq -r .summary.missed "$out/report.json")

# One note per missed bug, next to the line in the diff.
jq -r '
	def text: gsub("%"; "%25") | gsub("\r"; "%0D") | gsub("\n"; "%0A");
	def field: text | gsub(":"; "%3A") | gsub(","; "%2C");
	.bugs[]
	| select(any(.results[]; .verdict == "missed" or .verdict == "not-exercised"))
	| "::warning file=\(.bug.file | field),line=\(.bug.line),title=\("No test notices: " + .bug.title | field)::\(.bug.why + "\n\n" + .bug.diff | text)"
' "$out/report.json"

{
	echo "$MARK"
	echo '### 💩 crapify'
	echo
	"${crapify[@]}" show --md
	echo
	echo '<sub>Bugs were planted in a copy, one at a time. Write the missing tests with <code>npx crapifyme fix</code>, or mute a harmless bug by its id in <code>.crapifyignore</code>. <a href="https://crapify.me">What is this?</a></sub>'
} >"$out/comment.md"
cat "$out/comment.md" >>"$GITHUB_STEP_SUMMARY"

if [[ $COMMENT == true && -n $PR ]]; then
	# GitHub turns down comments above 65536 characters.
	if (($(wc -c <"$out/comment.md") > 60000)); then
		printf '%s\n### 💩 crapify\n\nYour tests missed %s bugs. The list is too long for a comment: see the summary of this run.\n' "$MARK" "$missed" >"$out/comment.md"
	fi
	jq -n --rawfile body "$out/comment.md" '{body: $body}' >"$out/body.json"
	api="repos/$GITHUB_REPOSITORY/issues"
	# Only its own comments: anyone could write the mark into theirs.
	old=$(gh api --paginate "$api/$PR/comments" --jq ".[] | select((.body | startswith(\"$MARK\")) and .user.type == \"Bot\") | .id" 2>/dev/null | head -1 || true)
	if [[ -n $old ]]; then
		gh api -X PATCH "$api/comments/$old" --input "$out/body.json" --silent || denied=1
	elif ((missed > 0)); then
		gh api "$api/$PR/comments" --input "$out/body.json" --silent || denied=1
	fi
	if [[ -n ${denied:-} ]]; then
		echo '::notice::No permission to comment, so the report is only in the summary of this run. Give the job "pull-requests: write". Pull requests from forks never get it.'
	fi
fi
if [[ $code == 1 ]]; then
	echo "::error::Fewer than $FAIL_UNDER% of the planted bugs were caught"
fi
exit "$code"
