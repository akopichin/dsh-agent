/**
 * Что делает команда для Mac и какое разрешение ей нужно.
 * classify возвращает { refuse } либо { argv, needs, push }:
 * needs: [] выполнить сразу, ['ask'] только кнопкой, иначе действия из договорённостей;
 * push: [{ src, dst, force }] с полными именами веток и тегов, чтобы выполнить именно показанный коммит;
 * removed: какие ветки и теги сервера удаляются;
 * argv: null, если это скрипт для оболочки.
 */
export function classify(command, { defaultBranches, tags }) {
  const argv = tokenize(command);
  const known = argv && Object.hasOwn(PROGRAMS, argv[0]) ? PROGRAMS[argv[0]](argv.slice(1), { defaultBranches, tags }) : null;
  if (known) return known.refuse ? known : { argv, push: [], ...known };
  // Иначе коммит нельзя ни показать, ни закрепить.
  if (PUSH.test(command)) return refuse(SIMPLE_PUSH);
  if (TOKEN.test(command)) return refuse('Секреты не показываю');
  return { argv, push: [], needs: ['ask'] };
}

/** Виды команд, которые можно разрешить навсегда с любыми аргументами. Остальное разрешается только точным текстом. */
const KINDS = [
  'go test', 'go build', 'go vet', 'go list', 'golangci-lint run', 'cargo test', 'cargo build', 'cargo check', 'cargo clippy', 'pytest', 'node --test',
  'npm test', 'npm run *', 'pnpm test', 'pnpm run *', 'yarn test', 'yarn run *', 'npx vitest', 'npx tsc', 'npx eslint',
  'git add', 'git commit', 'git pull', 'docker ps', 'docker logs',
].map((kind) => kind.split(' '));

/** «go test …» для go test ./pkg. Без вида возвращает саму команду. */
export function habit(command) {
  const argv = tokenize(command) ?? [];
  const kind = KINDS.find((words) => words.every((word, index) => (word === '*' ? /^[\w:.-]+$/.test(argv[index] ?? '') && !argv[index].startsWith('-') : word === argv[index])));
  return kind ? `${argv.slice(0, kind.length).join(' ')} …` : command;
}

const READ = { needs: [] };
const refuse = (reason) => ({ refuse: reason });
const needs = (...actions) => ({ needs: [...new Set(actions)] });

// Ищутся во всём тексте: перед командой бывают переменные, путь или sh -c.
const TOKEN = /\bgh\s+auth\s+token\b/;
export const PUSH = /\bgit\s+(-\S+\s+([^-\s]\S*\s+)?)*push\b/;
const SIMPLE_PUSH = 'Push присылай отдельной командой в простой форме: git push origin ветка. Ветки и теги называй по имени, лишние флаги убери';
const NAME = /^[\p{L}\d_][\p{L}\d_.\/+-]*$/u;

/** Слова простой команды. null: нужна оболочка (подстановки, каналы, несколько команд). */
export function tokenize(command) {
  const text = command.trim();
  const word = /(?:'[^'\n]*'|"[^"$`\\\n]*"|[^\s'"\\;|&$`<>*?(){}[\]!]+)+/y;
  const argv = [];
  let position = 0;
  while (position < text.length) {
    word.lastIndex = position;
    const raw = word.exec(text)?.[0];
    if (raw === undefined || /^[~#]/.test(raw)) return null;
    argv.push(raw.replaceAll(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
    position += raw.length;
    const gap = /[ \t]*/y;
    gap.lastIndex = position;
    position += gap.exec(text)[0].length;
  }
  return argv.length > 0 ? argv : null;
}

/**
 * Делит слова на флаги и остальное. null: есть флаг не из списка.
 * equal: значение только через «=», valued: через «=» или следующим словом. Путать их нельзя:
 * git show --pretty --output=файл записал бы файл, а не прочитал формат.
 */
function parse(args, { flags = '', equal = '', valued = '' }) {
  const lists = { flags: flags.split(' '), equal: equal.split(' '), valued: valued.split(' ') };
  const found = new Map();
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const [name, ...value] = arg.split('=');
    if (arg === '--') return { found, rest: [...rest, ...args.slice(index + 1)] };
    if (!arg.startsWith('-')) {
      rest.push(arg);
    } else if (lists.flags.includes(arg)) {
      found.set(arg, true);
    } else if (value.length > 0 && (lists.equal.includes(name) || lists.valued.includes(name))) {
      found.set(name, value.join('='));
    } else if (lists.valued.includes(arg)) {
      index += 1;
      found.set(arg, args[index]);
    } else {
      return null;
    }
  }
  return { found, rest };
}

const PROGRAMS = {
  git: ([subcommand, ...args], context) => (Object.hasOwn(GIT, subcommand ?? '') ? GIT[subcommand](args, context) : null),
  gh: ([group, action, ...args]) => {
    if (group === 'api') return ghApi(action === undefined ? [] : [action, ...args]);
    const name = `${group} ${action}`;
    return Object.hasOwn(GH, name) ? GH[name](args) : null;
  },
  make: (args) => {
    // Значение переменной make выполнил бы как код: $(shell …).
    const targets = args.filter((arg) => !/^(VERSION|TAG)=[\w.-]*$/.test(arg));
    return targets.length === 1 && /^release[\w.-]*$/.test(targets[0]) ? needs('release') : null;
  },
};

const HISTORY = {
  flags: '--oneline --stat --shortstat --numstat --name-only --name-status --graph --decorate --all --no-color --patch -p --no-patch -s --cached --staged --first-parent --merges --no-merges --reverse --abbrev-commit --left-right --summary -w -1 -2 -3 -5 -10 -20 -30 -50',
  equal: '--format --pretty --since --until --author --grep --max-count --date',
  valued: '-n',
};
const readOnly = (options, check = () => true) => (args) => {
  const parsed = parse(args, options);
  return parsed && check(parsed.rest) ? READ : null;
};
const fromOrigin = (rest) => rest.length === 0 || (rest[0] === 'origin' && rest.every((name) => NAME.test(name)));

const GIT = {
  status: readOnly({ flags: '-s -b -sb --short --branch --porcelain --ignored' }),
  log: readOnly(HISTORY),
  show: readOnly(HISTORY),
  // Путь вне репозитория git diff прочитал бы как обычный файл.
  diff: readOnly(HISTORY, (rest) => rest.every((name) => !/^\/|(^|\/)\.\.(\/|$)/.test(name))),
  'rev-parse': readOnly({ flags: '--abbrev-ref --short --verify --show-toplevel -q' }),
  'ls-remote': readOnly({ flags: '--heads --tags --refs -h -t' }, fromOrigin),
  fetch: readOnly({ flags: '--tags --prune -p -t' }, fromOrigin),
  remote: (args) => (['', '-v', 'get-url origin', 'get-url --push origin'].includes(args.join(' ')) ? READ : null),
  branch(args) {
    const removal = parse(args, { flags: '-d -D --delete' });
    if (removal?.found.size > 0 && removal.rest.length > 0) return needs('delete');
    const listing = parse(args, { flags: '-v -vv -a -r --all --show-current --list --merged --no-merged --contains' });
    const filtered = ['--list', '--merged', '--no-merged', '--contains'].some((flag) => listing?.found.has(flag));
    return listing && (listing.rest.length === 0 || filtered) ? READ : null;
  },
  tag(args) {
    const listing = parse(args, { flags: '-l --list -n' });
    if (listing && (listing.rest.length === 0 || listing.found.has('-l') || listing.found.has('--list'))) return READ;
    const removal = parse(args, { flags: '-d --delete' });
    if (removal?.found.size > 0) return needs('delete');
    const creation = parse(args, { flags: '-a -s', valued: '-m' });
    return creation?.rest.length === 1 ? needs('tag') : null;
  },
  push,
};

// Через env в --jq и через --template видно окружение DSH.
const safeFilter = ({ found }) => !['--jq', '-q'].some((flag) => /env/i.test(found.get(flag) ?? ''));
const GH_READ = {
  flags: '--log --log-failed --comments -c --required --name-only --exit-status',
  valued: '--jq -q --json --state -s --limit -L --job -j --branch -b --workflow -w --author -A --head -H --base -B --status',
};
const ghRead = (args) => {
  const parsed = parse(args, GH_READ);
  return parsed && safeFilter(parsed) ? READ : null;
};
const GH_READS = ['pr list', 'pr view', 'pr checks', 'pr diff', 'run list', 'run view', 'run watch', 'issue list', 'issue view', 'release list', 'release view', 'workflow list'];

/** gh api только на чтение: без GET поля -f превратили бы запрос в изменяющий. */
function ghApi(args) {
  const parsed = parse(args, { flags: '--paginate --slurp -i --include', valued: '--jq -q -X --method -H --header -f --raw-field' });
  if (parsed?.rest.length !== 1 || !safeFilter(parsed)) return null;
  const { found, rest: [endpoint] } = parsed;
  const methods = ['-X', '--method'].filter((flag) => found.has(flag)).map((flag) => found.get(flag));
  const fields = found.has('-f') || found.has('--raw-field');
  if (methods.some((method) => method !== 'GET') || (fields && methods.length === 0)) return null;
  // Полный адрес увёл бы на другой сервер, graphql умеет менять, заголовок может подменить метод.
  return /:\/\/|^\/?graphql/i.test(endpoint) || args.some((arg) => /override/i.test(arg)) ? null : READ;
}

const GH = {
  ...Object.fromEntries(GH_READS.map((name) => [name, ghRead])),
  'pr create': (args) => {
    const parsed = parse(args, { flags: '--draft -d --fill -f', valued: '--title -t --body -b --base -B --head -H --label -l' });
    return parsed?.rest.length === 0 ? needs('open_pr') : null;
  },
  'pr merge': (args) => {
    const parsed = parse(args, { flags: '--squash -s --merge -m --rebase -r --delete-branch -d' });
    // Ссылка увела бы в чужой проект.
    if (parsed?.rest.length !== 1 || !/^\d+$/.test(parsed.rest[0])) return null;
    const removes = parsed.found.has('-d') || parsed.found.has('--delete-branch');
    return removes ? needs('merge', 'delete') : needs('merge');
  },
  'release create': (args) => {
    const parsed = parse(args, { flags: '--generate-notes --draft -d --prerelease -p --verify-tag', valued: '--title -t --notes -n --target' });
    return parsed?.rest.length === 1 ? needs('release') : null;
  },
};

/** git push: каждая ветка и тег должны быть названы, всё остальное отклоняется. */
function push(args, { defaultBranches, tags }) {
  const letters = args.flatMap((arg) => (/^-[a-zA-Z]{2,}$/.test(arg) ? [...arg.slice(1)].map((letter) => `-${letter}`) : [arg]));
  const parsed = parse(letters, { flags: '-u --set-upstream --atomic --delete -d -f --force --force-with-lease --force-if-includes', equal: '--force-with-lease' });
  if (parsed === null) return refuse(SIMPLE_PUSH);
  const { found, rest: [remote, ...specs] } = parsed;
  if (remote !== 'origin' || specs.length === 0) return refuse(SIMPLE_PUSH);
  const removeAll = found.has('--delete') || found.has('-d');
  const forceAll = ['-f', '--force', '--force-with-lease', '--force-if-includes'].some((flag) => found.has(flag));

  const actions = [];
  const refs = [];
  const removed = [];
  for (const spec of specs) {
    const force = forceAll || spec.startsWith('+');
    const [src, dst = src, ...extra] = spec.replace(/^\+/, '').split(':');
    if (['HEAD', '@', 'tag', ''].includes(dst)) return refuse('Назови ветку или тег по имени: git push origin HEAD:ветка');
    const target = fullName(dst, tags);
    if (extra.length > 0 || target === null || (src !== '' && !NAME.test(src))) return refuse(SIMPLE_PUSH);
    const removes = removeAll || src === '';
    const main = target.startsWith(HEADS) && defaultBranches.includes(target.slice(HEADS.length));
    if (main && (force || removes)) return refuse('Force push в основную ветку и её удаление запрещены всегда');
    if (removes) {
      actions.push('delete');
      removed.push(target);
    } else {
      if (force) actions.push('ask');
      if (!target.startsWith(HEADS)) actions.push('tag');
      else actions.push(main ? 'push_main' : 'push_branch');
      refs.push({ src: src === dst ? target : src, dst: target, force });
    }
  }
  if (removed.length > 0 && refs.length > 0) return refuse('Удаление и отправку присылай разными командами');
  return { ...needs(...actions), push: refs, removed };
}

const HEADS = 'refs/heads/';

/** Полное имя на сервере. null: git понял бы такое имя по-своему. */
function fullName(name, tags) {
  if (!NAME.test(name)) return null;
  if (/^refs\/(heads|tags)\/./.test(name)) return name;
  if (/^(refs|heads|tags|remotes)\//.test(name)) return null;
  return tags.includes(name) ? `refs/tags/${name}` : `${HEADS}${name}`;
}
