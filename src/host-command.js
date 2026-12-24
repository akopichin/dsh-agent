/**
 * Что делает команда для Mac и какое разрешение ей нужно.
 * classify возвращает { refuse } либо { argv, needs, push }:
 * needs: [] выполнить сразу, ['ask'] только кнопкой, иначе действия из договорённостей;
 * push: [{ src, dst }] с полными именами веток и тегов, чтобы выполнить именно показанный коммит;
 * argv: null, если это скрипт для оболочки.
 */
export function classify(command, { defaultBranches, tags }) {
  const argv = tokenize(command);
  const known = argv && Object.hasOwn(PROGRAMS, argv[0]) ? PROGRAMS[argv[0]](argv.slice(1), { defaultBranches, tags }) : null;
  const verdict = known ?? ASK;
  if (verdict === ASK && FORCE_PUSH.test(command)) return refuse('Force push присылай отдельной командой: git push --force-with-lease origin ветка');
  if (TOKEN.test(command)) return refuse('Секреты не показываю');
  return verdict.refuse ? verdict : { argv, push: [], ...verdict };
}

const ASK = { needs: ['ask'] };
const READ = { needs: [] };
const refuse = (reason) => ({ refuse: reason });
const needs = (...actions) => ({ needs: [...new Set(actions)] });

const TOKEN = /\bgh\b[^]*\bauth\b[^]*\btoken\b/;
// Git принимает и сокращения вроде --forc.
const FORCE_PUSH = /\bpush\b[^]*\s["']?(-[a-zA-Z]*f|--fo|--mi|\+)/;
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

/** Делит слова на флаги и остальное. null: есть флаг не из списка. valued: флаги, за которыми идёт значение. */
function parse(args, { flags = '', valued = '' }) {
  const plain = new Set(flags.split(' '));
  const withValue = new Set(valued.split(' '));
  const found = new Map();
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const [name, ...value] = args[index].split('=');
    if (args[index] === '--') return { found, rest: [...rest, ...args.slice(index + 1)] };
    if (!args[index].startsWith('-')) rest.push(args[index]);
    else if (withValue.has(name) && value.length > 0) found.set(name, value.join('='));
    else if (withValue.has(args[index])) { index += 1; found.set(name, args[index]); } else if (plain.has(args[index])) found.set(name, true);
    else return null;
  }
  return { found, rest };
}

const PROGRAMS = {
  git: ([subcommand, ...args], context) => (Object.hasOwn(GIT, subcommand ?? '') ? GIT[subcommand](args, context) : null),
  gh: ([group, action, ...args]) => {
    const name = `${group} ${action}`;
    return Object.hasOwn(GH, name) ? GH[name](args) : null;
  },
  make: (args) => {
    const targets = args.filter((arg) => !/^\w+=/.test(arg));
    return targets.length === 1 && /^release[\w.-]*$/.test(targets[0]) ? needs('release') : null;
  },
};

const HISTORY = {
  flags: '--oneline --stat --shortstat --numstat --name-only --name-status --graph --decorate --all --no-color --patch -p --no-patch -s --cached --staged --first-parent --merges --no-merges --reverse --abbrev-commit --left-right --summary -w -1 -2 -3 -5 -10 -20 -30 -50',
  valued: '--format --pretty --since --until --author --grep --max-count -n --date',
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
    const listing = parse(args, { flags: '-v -vv -a -r --all --show-current --list', valued: '--merged --no-merged --contains' });
    return listing && (listing.rest.length === 0 || listing.found.has('--list')) ? READ : null;
  },
  tag(args) {
    const listing = parse(args, { flags: '-l --list -n' });
    if (listing && (listing.rest.length === 0 || listing.found.has('-l') || listing.found.has('--list'))) return READ;
    const removal = parse(args, { flags: '-d --delete' });
    if (removal?.found.size > 0) return needs('delete');
    const creation = parse(args, { flags: '-a -s', valued: '-m' });
    return creation && creation.rest.length <= 2 ? needs('tag') : null;
  },
  push,
};

const GH_READ = {
  flags: '--log --log-failed --comments -c --required --name-only',
  valued: '--json --jq -q --template -t --state -s --limit -L --job -j --branch -b --workflow -w --author -A --head -H --base -B --status',
};
const GH = {
  'pr list': readOnly(GH_READ),
  'pr view': readOnly(GH_READ),
  'pr checks': readOnly(GH_READ),
  'pr diff': readOnly(GH_READ),
  'run list': readOnly(GH_READ),
  'run view': readOnly(GH_READ),
  'pr create': (args) => {
    const parsed = parse(args, { flags: '--draft -d --fill -f', valued: '--title -t --body -b --base -B --head -H --label -l' });
    return parsed?.rest.length === 0 ? needs('open_pr') : null;
  },
  'pr merge': (args) => {
    const parsed = parse(args, { flags: '--squash -s --merge -m --rebase -r --delete-branch -d' });
    if (parsed?.rest.length !== 1) return null;
    const removes = parsed.found.has('-d') || parsed.found.has('--delete-branch');
    return removes ? needs('merge', 'delete') : needs('merge');
  },
  'release create': (args) => {
    const parsed = parse(args, { flags: '--generate-notes --draft -d --prerelease -p --verify-tag', valued: '--title -t --notes -n --target' });
    return parsed?.rest.length === 1 ? needs('release') : null;
  },
};

/** git push: каждая ветка и тег должны быть названы. */
function push(args, { defaultBranches, tags }) {
  const letters = args.flatMap((arg) => (/^-[a-zA-Z]{2,}$/.test(arg) ? [...arg.slice(1)].map((letter) => `-${letter}`) : [arg]));
  const parsed = parse(letters, {
    flags: '-u --set-upstream --atomic --delete -d -f --force --force-with-lease --force-if-includes', valued: '--force-with-lease',
  });
  // --force-with-lease без «=» значения не забирает.
  if (args.includes('--force-with-lease')) return push(args.map((arg) => (arg === '--force-with-lease' ? '--force' : arg)), { defaultBranches, tags });
  if (parsed === null) return null;
  const { found, rest: [remote, ...specs] } = parsed;
  if (remote === undefined || specs.length === 0) return refuse('Назови явно, куда и что пушить: git push origin ветка');
  if (remote !== 'origin') return null;
  const removeAll = found.has('--delete') || found.has('-d');
  const forceAll = ['-f', '--force', '--force-with-lease', '--force-if-includes'].some((flag) => found.has(flag));

  const actions = [];
  const refs = [];
  for (const spec of specs) {
    const forced = forceAll || spec.startsWith('+');
    const [src, dst = src, ...extra] = spec.replace(/^\+/, '').split(':');
    if (['HEAD', '@', 'tag', ''].includes(dst)) return refuse('Назови ветку или тег по имени: git push origin HEAD:ветка');
    const target = fullName(dst, tags);
    if (extra.length > 0 || target === null || (src !== '' && !NAME.test(src))) return null;
    const removes = removeAll || src === '';
    const main = target.startsWith(HEADS) && defaultBranches.includes(target.slice(HEADS.length));
    if (main && (forced || removes)) return refuse('Force push в основную ветку и её удаление запрещены всегда');
    if (removes) actions.push('delete');
    else {
      if (forced) actions.push('ask');
      if (!target.startsWith(HEADS)) actions.push('tag');
      else actions.push(main ? 'push_main' : 'push_branch');
      refs.push({ src: src === dst ? target : src, dst: target, force: forced });
    }
  }
  // Удаление вместе с отправкой закрепить за коммитом нельзя.
  if (actions.includes('delete') && refs.length > 0) return refuse('Удаление и отправку присылай разными командами');
  return { ...needs(...actions), push: refs };
}

const HEADS = 'refs/heads/';

/** Полное имя на сервере. null: git понял бы такое имя по-своему. */
function fullName(name, tags) {
  if (!NAME.test(name)) return null;
  if (/^refs\/(heads|tags)\/./.test(name)) return name;
  if (/^(refs|heads|tags|remotes)\//.test(name)) return null;
  return tags.includes(name) ? `refs/tags/${name}` : `${HEADS}${name}`;
}
