import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classify, habit, tokenize } from '../src/host-command.js';

const context = { defaultBranches: ['main', 'master', 'trunk'], tags: ['v1.0'] };
const verdict = (command) => {
  const { refuse, needs } = classify(command, context);
  return refuse ? 'отказ' : needs.join(',') || 'сразу';
};
const table = (expected, commands) => test(`${expected}: ${commands.length} команд`, () => {
  for (const command of commands) assert.equal(verdict(command), expected, command);
});

table('сразу', [
  'git status', 'git status -sb', 'git log --oneline -5 main..HEAD', 'git diff --stat main', 'git diff main -- src/a.js', 'git show HEAD~1',
  'git ls-remote --heads origin', 'git fetch origin main', 'git remote -v', 'git branch -vv', 'git branch --list feat', 'git branch --merged main', 'git tag', 'git tag -l v1',
  'gh pr checks 12', 'gh run view 5 --log-failed', 'gh pr list --state open --json number', 'git log --pretty=oneline -n 5 --since=yesterday',
  'gh api /user', "gh api 'repos/a/b/actions/runs?per_page=5' --jq '.workflow_runs[].name'", 'gh api -X GET search/issues -f q=x', 'gh api --paginate -H "Accept: application/json" repos/a/b/tags',
  'gh run view 5 --json jobs --jq .jobs', 'gh run watch 5 --exit-status', 'gh issue view 3', 'gh release list',
]);
table('push_branch', ['git push origin feat', 'git push -u origin feat', 'git push origin feat/a:feat/a', 'git push origin HEAD:feat', 'git push origin refs/heads/feat', 'git push --atomic origin a b']);
table('push_main', ['git push origin main', 'git push origin "ma"in', 'git push origin HEAD:main', 'git push origin x:refs/heads/main', 'git push origin trunk', 'git push origin refs/heads/master']);
table('tag', ['git push origin v1.0', 'git push origin refs/tags/v2', 'git tag v2', 'git tag -a v2 -m "вторая версия"']);
table('push_main,tag', ['git push --atomic origin main v1.0']);
table('delete', ['git push origin --delete feat', 'git push origin :feat', 'git push -d origin feat', 'git branch -D feat', 'git tag -d v1.0']);
table('open_pr', ['gh pr create --title "Fix auth token refresh" --body x', 'gh pr create --title "Новое" --body "Текст" --base main', 'gh pr create --fill --draft']);
table('merge', ['gh pr merge 12 --squash']);
table('merge,delete', ['gh pr merge 12 --squash --delete-branch']);
table('release', ['make release', 'make release-3.x VERSION=3.5.1', 'gh release create v1.0 --generate-notes']);
table('ask,push_branch', ['git push -f origin feat', 'git push origin +feat', 'git push --force-with-lease origin feat', 'git push -fu origin feat', 'git push origin feat --force']);
table('ask', [
  'git show --pretty --output=README', 'git log --format --output=x -1', 'git log --since --output=x', 'gh pr view 1 --json title --jq env', 'gh pr list --template x',
  "make release VERSION='$(shell id)'", 'make release SHELL=/x', 'gh pr merge https://github.com/a/b/pull/5 --squash', 'git tag v2 other', 'git stash push', 'git commit -m "fix push" && ls', 'rm -rf dist', 'echo gh token',
  'git -C /tmp status', 'git -c core.pager=x log', 'git diff --output=x', 'git diff --no-index a b', 'git diff /dev/null /etc/passwd', 'git diff a ../../b',
  'git fetch --upload-pack=x origin', 'git fetch ext::sh', 'git branch new', 'git commit -m x', 'git config alias.status "!sh"',
  'gh pr view 1 -R a/b', 'gh pr merge 12 --admin', 'gh pr create --body-file x', 'gh release create v1.0 file.zip',
  'gh api', 'gh api -X DELETE repos/a/b', 'gh api -XPOST x', 'gh api -X GET --method POST x', 'gh api x -f a=b', 'gh api x -F a=@file', 'gh api x --input f', 'gh api graphql', 'gh api /graphql', 'gh api https://evil.example/x',
  'gh api x --hostname y', 'gh api x --jq env.TOKEN', "gh api x -q '$ENV'", 'gh api x -H "X-HTTP-Method-Override: DELETE"', 'gh api x --template y',
  'make', 'make test', 'make release test', 'make -f x release', 'npm test', 'FOO=1 git status', '/bin/git status', './deploy.sh',
  'git status; rm -rf x', 'git status && ls', 'git log | head', 'git status $(id)', 'git status `id`', 'git log "$(id)"', 'git status > x', 'git status\nls', 'cat ~/.ssh/id_rsa', "git log 'a", 'constructor', 'git constructor', '',
]);
table('отказ', [
  'git push --tags origin feat', 'git push --all origin', 'git push git@github.com:a/b.git feat', 'git push --no-verify origin feat', 'git push origin heads/main', 'git push origin "refs/heads/*"',
  'git push origin refs/changes/1', 'git push -q origin feat', 'git -C /tmp push origin feat', 'cd x && git push origin feat', 'HUSKY=0 git push --force origin main', 'HUSKY=0 git push origin feat', '/usr/bin/git push -f origin main', 'sh -c "git push -f origin main"', 'git -c a=b push origin feat', 'sh -c "gh auth token"',
  'git push', 'git push origin', 'git push origin HEAD', 'git push origin @', 'git push origin tag v1.0', 'git push -f origin main', 'git push origin +main', 'git push origin +HEAD:main', 'git push origin main --force',
  'git push --force-with-lease=main:abc origin main', 'git push origin feat main -f', 'git push origin :main', 'git push --delete origin refs/heads/main', 'git push origin feat :old',
  'git push --forc origin main', 'git push --mirror origin', 'git -C x push -f origin main', 'cd x && git push --force origin main', 'gh auth token', 'echo $(gh auth token)',
]);

test('ветки получают полные имена, источник сохраняется', () => {
  assert.deepEqual(classify('git push origin feat HEAD:main v1.0 +x:y', context).push, [
    { src: 'refs/heads/feat', dst: 'refs/heads/feat', force: false },
    { src: 'HEAD', dst: 'refs/heads/main', force: false },
    { src: 'refs/tags/v1.0', dst: 'refs/tags/v1.0', force: false },
    { src: 'x', dst: 'refs/heads/y', force: true },
  ]);
});

test('кавычки снимаются, скрипт для оболочки не разбирается', () => {
  assert.deepEqual(tokenize(`gh pr create --title 'Два слова' --body "a; b | c"`), ['gh', 'pr', 'create', '--title', 'Два слова', '--body', 'a; b | c']);
  for (const script of ['a; b', 'a $b', 'a "$b"', 'a \\\n b', 'a *', '~/x', '# x', '']) assert.equal(tokenize(script), null, script);
  assert.equal(classify('npm test | tail', context).argv, null);
});

test('вид команды: сборка и тесты с любыми аргументами, опасное только точным текстом', () => {
  assert.equal(habit('go test -race ./pkg/a'), 'go test …');
  assert.equal(habit('npm run lint -- --fix'), 'npm run lint …');
  assert.equal(habit('git commit -m "a b"'), 'git commit …');
  for (const command of ['go test ./... && rm -rf x', 'npm run', 'npm run -s build', 'npm publish', 'make test release', 'gh pr merge 1 --admin', 'gh api -X DELETE a', 'rm -rf dist', 'node x.js', 'go testx']) assert.equal(habit(command), command, command);
});
