'use strict';

const test = require('node:test');
const assert = require('node:assert');
const H = require('../.test-build/lib/extensionHost');

/*
 * The routing table is the security boundary. Everything an extension is able
 * to do to the app is a name on one of these lists, and anything that is not on
 * one of them has no channel to travel down — there is no default.
 */
test('every call is routed by name, and an unknown name goes nowhere', () => {
  assert.equal(H.route('status'), 'git');
  assert.equal(H.route('commit'), 'git');
  assert.equal(H.route('kube.list'), 'kube');
  assert.equal(H.route('kube.remove'), 'kube');
  assert.equal(H.route('kube.follow'), 'kube-stream');
  assert.equal(H.route('kube.ask'), 'app');
  assert.equal(H.route('kube.shell'), 'app');
  assert.equal(H.route('spring.projects'), 'spring');
  assert.equal(H.route('spring.start'), 'spring');
  assert.equal(H.route('spring.stop'), 'spring');
  assert.equal(H.route('spring.actuator'), 'spring');
  assert.equal(H.route('spring.shell'), 'app');
  assert.equal(H.route('spring.ask'), 'app');
  assert.equal(H.route('spring.debugger'), 'app');
  assert.equal(H.route('spring.exec'), null, 'a Spring panel cannot run a command of its own either');
  assert.equal(H.route('spring.'), null);

  assert.equal(H.route('kube.exec'), null, 'there is no verb that runs a command of the extension’s choosing');
  // Drain arrived once it could be watched: it is a stream, because the whole
  // point is seeing it stop against a disruption budget.
  assert.equal(H.route('kube.drain'), 'kube-stream');
  assert.equal(H.route('kube.edit'), null, 'there is no verb that opens an editor of its own');
  assert.equal(H.route('kube.patch'), null);
  assert.equal(H.route('kube.'), null);
  assert.equal(H.route('list'), null, 'a bare list would not say which subsystem it means');
  assert.equal(H.route('eval'), null);
  assert.equal(H.route('__proto__'), null);
  assert.equal(H.route('toString'), null, 'the table is a Map, so nothing inherited is callable');
  assert.equal(H.allowed('kube.logs'), true);
  assert.equal(H.allowed('rm'), false);

  // Helm is a different tool and gets a different door.
  assert.equal(H.route('helm.releases'), 'helm');
  assert.equal(H.route('helm.rollback'), 'helm');
  assert.equal(H.route('helm.install'), null, 'installing a chart is not something a panel may do');
  assert.equal(H.route('helm.upgrade'), null);
  assert.equal(H.route('helm.'), null);
});

test('rolling a release back says what goes with it', () => {
  const back = H.needsConsent('helm.rollback', { name: 'jenkins', revision: 24, namespace: 'jenkins', context: 'live' });
  assert.match(back, /Roll jenkins back to revision 24 in namespace jenkins on live/);
  assert.match(back, /Everything changed since that revision goes with it/);

  assert.match(H.needsConsent('helm.uninstall', { name: 'redis', namespace: 'dev' }), /Uninstall redis in namespace dev/);
  assert.equal(H.needsConsent('helm.history', { name: 'jenkins' }), null);
  assert.equal(H.needsConsent('helm.values', { name: 'jenkins' }), null);
});

test('the questions asked before changing a cluster name where, not just what', () => {
  const remove = H.needsConsent('kube.remove', { kind: 'Deployment', name: 'api', namespace: 'prod', context: 'live' });
  assert.match(remove, /Delete Deployment api in namespace prod on live/);
  assert.match(remove, /Nothing brings it back/);

  const zero = H.needsConsent('kube.scale', { kind: 'Deployment', name: 'api', namespace: 'prod', replicas: 0 });
  assert.match(zero, /to zero in namespace prod/);
  // Scaling up or down is a normal thing to do and is not worth a dialog.
  assert.equal(H.needsConsent('kube.scale', { name: 'api', replicas: 3 }), null);
  assert.equal(H.needsConsent('kube.restart', { name: 'api' }), null);
  assert.equal(H.needsConsent('kube.list', { kind: 'pods' }), null);

  assert.match(H.needsConsent('kube.apply', { namespace: 'prod' }), /Apply this manifest in namespace prod/);
  // A dry run is a question: the server validates it and throws it away.
  assert.equal(H.needsConsent('kube.apply', { namespace: 'prod', dryRun: true }), null);

  /*
   * When something else owns the object, the question says so. Editing a
   * Helm-installed resource by hand works, and then the next upgrade puts it
   * back — which is a confusing afternoon if nobody mentioned it.
   */
  const owned = H.needsConsent('kube.apply', {
    namespace: 'argocd',
    yaml: 'metadata:\n  annotations:\n    meta.helm.sh/release-name: argocd\n',
  });
  assert.match(owned, /Helm installed this, as part of the release "argocd"/);
  assert.match(owned, /next upgrade of that release will put it back/);
  assert.ok(!/Helm installed/.test(H.needsConsent('kube.apply', { yaml: 'kind: ConfigMap' }) ?? ''));
  /*
   * The question says how much is about to change, and catches the one thing
   * an editor makes easy to do by accident: a name changed in the text is not
   * a rename, it is a second object.
   */
  const edited = H.needsConsent('kube.apply', {
    kind: 'Deployment', name: 'web', namespace: 'shop', added: 2, removed: 1,
    yaml: 'kind: Deployment\nmetadata:\n  labels:\n    name: not-this-one\n  name: web\nspec: {}\n',
  });
  assert.match(edited, /2 lines added, 1 line removed in Deployment web\./);
  assert.ok(!/leaves web as it is/.test(edited));
  const renamed = H.needsConsent('kube.apply', {
    kind: 'Deployment', name: 'web', added: 1, removed: 1,
    yaml: 'kind: Deployment\nmetadata:\n  name: web2\nspec: {}\n',
  });
  assert.match(renamed, /This text is Deployment web2, not Deployment web/);
  assert.match(renamed, /leaves web as it is/);
  // Argo CD puts things back too, and sooner than Helm does.
  const synced = H.needsConsent('kube.apply', { yaml: 'metadata:\n  labels:\n    argocd.argoproj.io/instance: shop-app\n' });
  assert.match(synced, /Argo CD manages this, as part of the application "shop-app"/);
  // Asking what the account may do changes nothing and is never a question.
  assert.equal(H.needsConsent('kube.can', { kind: 'deployments' }), null);
  // Replacing is said as what it is: the object whole, and what is not in the text gone.
  const replaced = H.needsConsent('kube.apply', { kind: 'Deployment', name: 'web', namespace: 'shop', replace: true, yaml: 'kind: Deployment\nmetadata:\n  name: web\n' });
  assert.match(replaced, /Replace Deployment web in namespace shop with this manifest/);
  assert.match(replaced, /anything that is not in the text is taken off it/);
  assert.equal(H.needsConsent('kube.apply', { replace: true, dryRun: true, yaml: 'x' }), null);
  /*
   * A patch says what it will change, because it can. "Apply this manifest?" is
   * a question nobody can answer without reading the manifest; a list of four
   * lines is a question you can actually answer.
   */
  const patched = H.needsConsent('kube.configure', {
    kind: 'Deployment',
    name: 'api',
    namespace: 'prod',
    summary: ['image of api: registry/api:1 → registry/api:2', 'memory limit of api: 1Gi → 2Gi'],
    patch: { spec: { template: {} } },
  });
  assert.match(patched, /Change Deployment api in namespace prod/);
  assert.match(patched, /• image of api: registry\/api:1 → registry\/api:2/);
  assert.match(patched, /• memory limit of api: 1Gi → 2Gi/);
  assert.equal(H.needsConsent('kube.configure', { name: 'api', dryRun: true }), null);
  // Scaling to zero still says what scaling to zero means, whichever form it took.
  assert.match(
    H.needsConsent('kube.configure', { name: 'api', summary: ['replicas: 3 → 0'], patch: { spec: { replicas: 0 } } }),
    /everything it runs stops/,
  );

  assert.match(H.needsConsent('kube.cordon', { name: 'node-1' }), /Stop scheduling/);

  const drain = H.needsConsent('kube.drain', { name: 'ip-10-0-1-2', context: 'live' });
  assert.match(drain, /Move everything off ip-10-0-1-2 on live/);
  assert.match(drain, /disruption budget/);

  // Several at once: the count is the part that is easy to get wrong.
  assert.match(
    H.needsConsent('kube.remove', { kind: 'Pod', count: 7, namespace: 'prod' }),
    /Delete 7 Pods in namespace prod/,
  );
  assert.match(H.needsConsent('kube.remove', { kind: 'Pod', name: 'one', count: 1 }), /Delete Pod one/);
  assert.equal(H.needsConsent('kube.cordon', { name: 'node-1', on: false }), null, 'putting a node back is not destructive');

  // The git ones still behave the way they did.
  assert.match(H.needsConsent('push', { force: true }), /Force-push/);
  assert.equal(H.needsConsent('push', {}), null);
});

test('a name that would break out of a shell is refused rather than escaped', () => {
  assert.equal(H.shellQuote('web-7d9f', 'The pod'), "'web-7d9f'");
  assert.equal(H.shellQuote('a b; rm -rf ~', 'The pod'), "'a b; rm -rf ~'");
  assert.throws(() => H.shellQuote("it's", 'The pod'), /contains a quote/);
  assert.throws(() => H.shellQuote('', 'The pod'), /missing/);
});

test('the shell command is built by the app from named parts', () => {
  const line = H.execCommand({
    context: 'arn:aws:eks:sa-east-1:1:cluster/k8s',
    namespace: 'prod',
    pod: 'api-7d9f',
    container: 'api',
  });
  assert.equal(
    line,
    "kubectl --context 'arn:aws:eks:sa-east-1:1:cluster/k8s' --namespace 'prod' exec -it 'api-7d9f' -c 'api' " +
      "-- sh -c 'command -v bash >/dev/null && exec bash || exec sh'",
  );

  // With nothing to scope by, it is still one well-formed command line.
  assert.equal(
    H.execCommand({ pod: 'api' }),
    "kubectl exec -it 'api' -- sh -c 'command -v bash >/dev/null && exec bash || exec sh'",
  );
});

test('a cluster is called what people call it, not what kubeconfig calls it', () => {
  // An EKS context is an ARN and a GKE one is four fields joined by
  // underscores. Neither fits on a tab; the last segment is the name.
  assert.equal(H.shortContext('arn:aws:eks:sa-east-1:532465846520:cluster/kubrik-k8s'), 'kubrik-k8s');
  assert.equal(H.shortContext('gke_my-project_us-central1-a_staging'), 'staging');
  assert.equal(H.shortContext('docker-desktop'), 'docker-desktop');
  assert.equal(H.shortContext(''), '');
  // An ARN with no slash in it is unusual, and is still better than nothing.
  assert.equal(H.shortContext('arn:aws:eks:x'), 'arn:aws:eks:x');
});

test('a kubectl terminal is an alias, so nothing outside the tab changes', () => {
  // Two layers of quoting: single on the outside so the alias is one word,
  // double on the inside so a name with a space in it stays one argument.
  assert.equal(
    H.terminalSetup({ context: 'arn:aws:eks:sa-east-1:1:cluster/k8s', namespace: 'prod' }),
    `alias k='kubectl --context "arn:aws:eks:sa-east-1:1:cluster/k8s" --namespace "prod"'`,
  );
  assert.equal(H.terminalSetup({ context: 'prod' }), `alias k='kubectl --context "prod"'`);
  assert.equal(H.terminalSetup({}), `alias k='kubectl'`);
  // Nothing that a shell would read as an expansion when the alias is used.
  assert.throws(() => H.terminalSetup({ context: 'a$(whoami)' }), /cannot pass to a shell safely/);
});

/*
 * The graph puts "Rebase onto this" next to "Merge into current". They read
 * alike and one of them replays every commit on the branch under a new hash, so
 * that one is asked about and the other is not.
 */
test('a rebase says what it is about to rewrite; a merge is left alone', () => {
  const asked = H.needsConsent('rebase', { ref: 'origin/main' });
  assert.match(asked, /Rebase the current branch onto origin\/main/);
  assert.match(asked, /replayed as a new one/);
  assert.equal(H.needsConsent('merge', { ref: 'origin/main' }), null);
  assert.equal(H.needsConsent('checkout', { ref: 'main' }), null);
});

/*
 * The terminal a Spring panel opens stands in the application's folder with
 * its JDK first — two named parts, each one word to the shell, and nothing
 * the panel typed.
 */
test('a spring shell is a cd and a JAVA_HOME, quoted', () => {
  assert.equal(H.springShellSetup({ dir: '/w/my app' }), "cd '/w/my app'");
  assert.equal(
    H.springShellSetup({ dir: '/w/app', javaHome: '/jdk/17' }),
    `cd '/w/app' && export JAVA_HOME='/jdk/17' && export PATH="$JAVA_HOME/bin:$PATH"`,
  );
  assert.throws(() => H.springShellSetup({ dir: "/w/it's" }), /quote/);
  assert.throws(() => H.springShellSetup({ dir: '' }), /missing/);
});

test('the debugger terminal is jdb attached to the port the app chose, in the folder, with the sources', () => {
  assert.equal(
    H.jdbCommand({ dir: '/w/app', port: 5005, javaHome: '/jdk/25' }),
    `cd '/w/app' && export JAVA_HOME='/jdk/25' && export PATH="$JAVA_HOME/bin:$PATH" && jdb -attach 5005 -sourcepath 'src/main/java:src/main/kotlin'`,
  );
  assert.equal(H.jdbCommand({ dir: '/w/app', port: 5006 }), `cd '/w/app' && jdb -attach 5006 -sourcepath 'src/main/java:src/main/kotlin'`);
  assert.throws(() => H.jdbCommand({ dir: '/w/app', port: Number('5005; ls') }), /not a port/);
  assert.throws(() => H.jdbCommand({ dir: '/w/app', port: 0 }), /not a port/);
});

/*
 * Maven and Gradle. Reading is free; the one thing that is not a read opens a
 * terminal, and the command in it is written here from named parts.
 */
test('the build verbs route to the reader, and run goes to the app', () => {
  assert.equal(H.route('build.root'), 'build');
  assert.equal(H.route('build.project'), 'build');
  assert.equal(H.route('build.tasks'), 'build');
  assert.equal(H.route('build.dependencies'), 'build');
  assert.equal(H.route('build.run'), 'app');
  assert.equal(H.route('build.exec'), null, 'there is no verb that runs a line of the panel’s choosing');
  assert.equal(H.route('build.write'), null, 'a build panel changes nothing on disk');
  assert.equal(H.route('build.'), null);
});

test('buildCommand writes the Maven line in the module, with the wrapper when there is one', () => {
  const run = H.buildCommand({
    tool: 'maven',
    root: '/p/shop',
    wrapper: true,
    dir: '/p/shop/core',
    goals: ['clean', 'install'],
    profiles: ['dev', 'fast'],
    skipTests: true,
    offline: true,
    extra: ['-Dtest=Foo*', '-X'],
  });
  assert.equal(run.command, "'/p/shop/mvnw' -o -Pdev,fast clean install -DskipTests '-Dtest=Foo*' -X");
  assert.equal(run.cwd, '/p/shop/core', 'in the module, the way IntelliJ runs it');
  assert.equal(run.title, 'mvn clean install');

  const plain = H.buildCommand({ tool: 'maven', root: '/p/shop', goals: ['compiler:compile'] });
  assert.equal(plain.command, 'mvn compiler:compile');
  assert.equal(plain.cwd, '/p/shop');
});

test('buildCommand writes the Gradle line at the root, with task paths as given', () => {
  const run = H.buildCommand({
    tool: 'gradle',
    root: '/p/shop',
    wrapper: true,
    goals: [':app:build'],
    skipTests: true,
    offline: true,
  });
  assert.equal(run.command, './gradlew --offline :app:build -x test');
  assert.equal(run.cwd, '/p/shop');
  assert.equal(run.title, 'gradle build');
  assert.equal(H.buildCommand({ tool: 'gradle', root: '/p/shop', goals: ['test'] }).command, 'gradle test');
});

test('buildCommand refuses a word a shell would read as anything else, and a module outside the project', () => {
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: ["install'; rm -rf ~"] }), /quote/);
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: [] }), /Nothing to run/);
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', dir: '/etc', goals: ['install'] }), /not inside/);
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', dir: '/pwned', goals: ['install'] }), /not inside/);
  // `..` is folded before the question is asked: `/p/shop/../../etc` starts
  // with `/p/shop/` and is `/etc`.
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p/shop', dir: '/p/shop/../../etc', goals: ['install'] }), /not inside/);
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p/shop', dir: '/p/shop/core/../../.ssh', goals: ['x'] }), /not inside/);
  assert.equal(H.buildCommand({ tool: 'maven', root: '/p/shop', dir: '/p/shop/./core/', goals: ['x'] }).cwd, '/p/shop/core');
  assert.equal(H.buildCommand({ tool: 'maven', root: '/p/shop/', dir: '/p/shop/core', goals: ['x'] }).cwd, '/p/shop/core', 'a trailing slash on the root is not a different root');
  assert.throws(() => H.buildCommand({ tool: 'npm', root: '/p', goals: ['x'] }), /not a build tool/);
  // A space or a dollar is quoted, not refused: `-Dexec.args="a b"` is a real thing to type.
  const spaced = H.buildCommand({ tool: 'maven', root: '/p', goals: ['exec:java'], extra: ['-Dexec.args=a b'] });
  assert.equal(spaced.command, "mvn exec:java '-Dexec.args=a b'");
  // zsh's `=cmd` expansion: quoted, and therefore text.
  assert.equal(H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], extra: ['=ls'] }).command, "mvn x '=ls'");
});

test('buildCommand lets through the flags that change how a build runs, and refuses the ones that change what it builds', () => {
  const ok = (tool, extra) => H.buildCommand({ tool, root: '/p', goals: ['x'], extra }).command;
  assert.equal(ok('maven', ['-pl', ':app', '-am', '-T', '4', '-Dspring.profiles.active=dev', '-Pprod,fast', '-U', '-X']), 'mvn x -pl :app -am -T 4 -Dspring.profiles.active=dev -Pprod,fast -U -X');
  assert.equal(ok('gradle', ['-x', 'test', '--tests', 'com.acme.FooTest', '--info', '--stacktrace', '-Pfoo=bar', '--rerun-tasks']), 'gradle x -x test --tests com.acme.FooTest --info --stacktrace -Pfoo=bar --rerun-tasks');

  const no = (tool, extra) => assert.throws(() => H.buildCommand({ tool, root: '/p', goals: ['x'], extra }), /not a flag a panel may pass/, extra.join(' '));
  no('maven', ['-f', '/etc/evil/pom.xml']);
  no('maven', ['--file', 'other.xml']);
  no('maven', ['-s', '/tmp/settings.xml']);
  no('maven', ['-gs', 'x']);
  no('maven', ['-t', 'toolchains.xml']);
  no('maven', ['-l', '/tmp/log']);
  no('gradle', ['--init-script', '/tmp/evil.gradle']);
  no('gradle', ['-I', 'x']);
  no('gradle', ['-b', 'other.gradle']);
  no('gradle', ['-p', '/other']);
  no('gradle', ['--project-dir', '/other']);
  no('gradle', ['-g', '/tmp/gradle-home']);
  no('gradle', ['-t', 'x', '-c', 'settings.gradle']);
  // The same letter is a different flag per tool.
  no('maven', ['-i']);
  no('gradle', ['-pl', ':app']);
  // System properties are fine, unless they relocate the build.
  no('maven', ['-Dmaven.repo.local=/tmp/x']);
  no('gradle', ['-Dorg.gradle.java.home=/x']);
  no('gradle', ['-Dorg.gradle.jvmargs=-javaagent:x.jar']);
  no('maven', ['-Duser.home=/x']);
  // A flag that wants a value does not take a flag as one.
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], extra: ['-pl', '-am'] }), /needs a value/);
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], extra: ['-pl'] }), /needs a value/);
  // Flags in the goals list are checked like flags anywhere.
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: ['-f', 'x'] }), /not a flag/);
  // A profile is an id (`!dev` deactivates one); anything a shell could read is not one.
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], profiles: ['a b'] }), /not a profile/);
  assert.throws(() => H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], profiles: ['x;rm'] }), /not a profile/);
  assert.equal(H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], profiles: ['!dev', 'ci'] }).command, "mvn '-P!dev,ci' x", 'a `!` would be a history expansion to zsh');
  assert.equal(H.buildCommand({ tool: 'maven', root: '/p', goals: ['x'], profiles: ['dev'] }).command, 'mvn -Pdev x');
});

test('deploying and publishing stop to ask; everything else in a build runs', () => {
  assert.match(H.needsConsent('build.run', { goals: ['clean', 'deploy'] }), /publishes the artifact/);
  assert.match(H.needsConsent('build.run', { goals: ['release:perform'] }), /publishes/);
  assert.match(H.needsConsent('build.run', { goals: [':lib:publish'] }), /publishes/);
  assert.match(H.needsConsent('build.run', { goals: ['publishAllPublicationsToGitHubRepository'] }), /publishes/);
  assert.equal(H.needsConsent('build.run', { goals: ['publishToMavenLocal'] }), null, 'local is local');
  assert.equal(H.needsConsent('build.run', { goals: ['publishMavenPublicationToMavenLocal'] }), null);
  assert.equal(H.needsConsent('build.run', { goals: ['clean', 'install'] }), null);
  assert.equal(H.needsConsent('build.run', { goals: ['spring-boot:run'] }), null);
  assert.equal(H.needsConsent('build.project', {}), null);
  assert.equal(H.needsConsent('build.run', undefined), null);
  // What is typed into the box is on the line too.
  assert.match(H.needsConsent('build.run', { goals: ['clean'], extra: ['deploy'] }), /publishes/);
  // An execution id is not part of the name; fully-qualified goals are goals.
  assert.match(H.needsConsent('build.run', { goals: ['deploy@release'] }), /publishes/);
  assert.match(H.needsConsent('build.run', { goals: ['org.apache.maven.plugins:maven-deploy-plugin:3.1.1:deploy'] }), /publishes/);
  assert.match(H.needsConsent('build.run', { goals: ['site:deploy'] }), /publishes/);
  assert.match(H.needsConsent('build.run', { goals: ['docker:push'] }), /publishes/);
  assert.match(H.needsConsent('build.run', { goals: ['jib:build'] }), /publishes/);
  assert.equal(H.needsConsent('build.run', { goals: ['jib:dockerBuild'] }), null, 'a local image is local');
  assert.match(H.needsConsent('build.run', { goals: ['nexus-staging:release'] }), /publishes/);
});

test('normalisePath folds dots and doubled slashes', () => {
  assert.equal(H.normalisePath('/p/shop/../../etc'), '/etc');
  assert.equal(H.normalisePath('/p/shop/./core//'), '/p/shop/core');
  assert.equal(H.normalisePath('/../x'), '/x');
  assert.equal(H.normalisePath('/'), '/');
});

/*
 * The Code Reviewer's door. Its writing mostly does not ask — a review is a
 * draft, a fix is written in a workshop — and the five that cannot be taken back
 * do, naming the PR and the branch.
 */
test('the reviewer routes by name, and asks only before what cannot be undone', () => {
  assert.equal(H.route('review.pr'), 'review');
  assert.equal(H.route('review.review'), 'review');
  assert.equal(H.route('review.merge'), 'review');
  assert.equal(H.route('review.shell'), 'app');
  assert.equal(H.route('review.ask'), 'app');
  // The pull request's own terminal, inside the panel, and the panel saying which PR it shows.
  assert.equal(H.route('review.terminal'), 'app');
  assert.equal(H.route('review.terminalAt'), 'app');
  assert.equal(H.route('review.constructor'), null);
  assert.equal(H.route('review.__proto__'), null);
  assert.equal(H.route('review.exec'), null);

  for (const quiet of ['review.review', 'review.publishFinding', 'review.fix', 'review.giveBack', 'review.approve', 'review.saveRepo']) {
    assert.equal(H.needsConsent(quiet, { prId: 7 }), null, `${quiet} should not stop to ask`);
  }
  // The merge is confirmed in the panel's own form, which names the target, the strategy and what is pending.
  assert.equal(H.needsConsent('review.merge', { prId: 7, repoName: 'App', target: 'main', strategy: 'SQUASH', skipping: ['2 finding(s) not published'] }), null);
  assert.match(H.needsConsent('review.push', { count: 2, branch: 'feature' }), /Push 2 commit\(s\) to origin\/feature\?[\s\S]*never forced/);
  assert.match(H.needsConsent('review.decline', { prId: 7 }), /Decline pull request #7/);
  assert.match(H.needsConsent('review.deleteRepo', { repoName: 'App' }), /Stop reviewing App/);
  assert.match(H.needsConsent('review.discardWorkshop', { prId: 7 }), /commits are gone unless they were handed back/);
  assert.match(H.needsConsent('review.discardWorkshop', { prId: 7, force: true, count: 2 }), /with the 2 fix\(es\) not handed back yet[\s\S]*findings come back/);
});

test('the reviewer\'s bus is readable from its panel and nothing more', () => {
  assert.equal(H.route('review.bus'), 'review');
  assert.equal(H.needsConsent('review.bus', {}), null);
});

/*
 * Every verb a shipped panel calls must be one the router knows.
 *
 * The router is an allow-list and there is no default channel, so a call it
 * does not recognise goes nowhere — and it goes nowhere *quietly*: the panel
 * gets a rejection it reports as a failed action, and from the outside the
 * button simply does nothing. That is exactly how `settleFinding` shipped
 * working end to end in the service, the store and the panel, and dead in the
 * one list nobody thought to add it to.
 */
const fs = require('node:fs');
const path = require('node:path');

test('nothing a panel calls is blocked by the router', () => {
  const dir = path.join(__dirname, '..', 'extensions');
  const missing = [];
  for (const id of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
    for (const file of fs.readdirSync(path.join(dir, id)).filter((name) => name.endsWith('.html'))) {
      const source = fs.readFileSync(path.join(dir, id, file), 'utf8');
      // `call('name'` — the panels' own helper, which prefixes its subsystem.
      const prefix = /function call\(name, args\) \{\s*return host\.call\('([a-z]+)\.'/.exec(source)?.[1] ?? '';
      for (const [, name] of source.matchAll(/(?<!host\.)\bcall\(\s*'([A-Za-z][\w.]+)'/g)) {
        const full = name.includes('.') || !prefix ? name : `${prefix}.${name}`;
        if (!H.allowed(full)) missing.push(`${id}/${file}: ${full}`);
      }
      for (const [, name] of source.matchAll(/host\.call\(\s*'([A-Za-z][\w.]*)'/g)) {
        // `host.call('review.' + name)` — the helper itself, and the comment describing it.
        if (name.endsWith('.')) continue;
        if (!H.allowed(name)) missing.push(`${id}/${file}: ${name}`);
      }
    }
  }
  assert.deepStrictEqual(
    [...new Set(missing)],
    [],
    'These panel calls are not in the router\'s lists, so they do nothing at all:\n  ' + [...new Set(missing)].join('\n  '),
  );
});

/*
 * Delivering a message is the app's call, not a panel's.
 *
 * Any extension may ask for one — that is the whole point of a delivery
 * extension — but it asks the *app*, which names the caller itself from the
 * panel the request came from. A panel that could name a delivery extension's
 * service by name could send under another extension's name, spend its
 * ceiling, and appear as it in somebody's outbox.
 */
test('anything may ask the app to deliver, and nothing may send as somebody else', () => {
  assert.equal(H.route('deliver'), 'app', 'every extension can ask');
  assert.equal(H.allowed('teams.send'), false, 'but not by naming the service');
  assert.equal(H.allowed('teams.deliverFor'), false, 'nor by naming the call the app makes');
  // The panel's own screens are still its own.
  assert.equal(H.route('teams.overview'), 'teams');
  assert.equal(H.route('teams.approve'), 'teams');
  assert.equal(H.allowed('teams.nonsense'), false);
});

// ── permissions for extensions that did not ship with the app ──────────────
{
  const host = H;
  const { PERMISSIONS } = require('../electron/extension-permissions');

  test('the renderer and the main process know the same permissions, in the same words', () => {
    assert.deepEqual(host.PERMISSIONS, PERMISSIONS);
  });

  test('every call an extension can make needs a permission that exists', () => {
    const names = ['status', 'push', 'kube.list', 'kube.remove', 'kube.follow', 'kube.forward', 'kube.drain', 'kube.shell',
      'helm.releases', 'helm.uninstall', 'build.tasks', 'build.run', 'spring.start', 'spring.ask', 'review.prs', 'review.merge',
      'teams.saveSettings', 'deliver', 'rc.overview', 'rc.connect', 'rc.host', 'rc.paste', 'rc.share'];
    const got = Object.fromEntries(names.map((name) => [name, host.permissionFor(name)]));
    assert.deepEqual(got, {
      status: 'git.read', push: 'git.write', 'kube.list': 'kube.read', 'kube.remove': 'kube.write', 'kube.follow': 'kube.read',
      'kube.forward': 'kube.write', 'kube.drain': 'kube.write', 'kube.shell': 'terminal', 'helm.releases': 'helm.read',
      'helm.uninstall': 'helm.write', 'build.tasks': 'build', 'build.run': 'terminal', 'spring.start': 'spring', 'spring.ask': 'terminal',
      'review.prs': 'review', 'review.merge': 'review', 'teams.saveSettings': 'teams', deliver: 'deliver',
      'rc.overview': 'rc.read', 'rc.connect': 'rc.write', 'rc.host': 'rc.read', 'rc.paste': 'rc.write', 'rc.share': 'rc.write',
    });
    // The pointer, keys and "drawn" go down a panel's own port to the engine, not through the app: they are not calls any more.
    for (const gone of ['rc.input', 'rc.drawn', 'rc.alive']) assert.equal(host.allowed(gone), false, gone);
    // Sharing this computer's own screen is the app's to do and nobody else's, whatever an extension was granted.
    assert.equal(host.permitted({ trusted: false, permissions: ['rc.read', 'rc.write'] }, 'rc.share'), false);
    assert.equal(host.permitted({ trusted: false, permissions: ['rc.read', 'rc.write'] }, 'rc.connect'), true);
    assert.equal(host.permitted({ trusted: true }, 'rc.share'), true);
    assert.match(host.needsConsent('rc.share', { on: true }), /^Share this computer's screen\?/);
    assert.match(host.needsConsent('rc.share', { on: false }), /^Stop sharing/);
    assert.equal(host.needsConsent('rc.share', { open: true }), null, 'opening the system\'s own settings changes nothing by itself');
    for (const permission of Object.values(got)) assert.ok(permission in PERMISSIONS, permission);
  });

  test('Timelogbook: reading is its own permission; connecting, running a tool and asking Claude are not', () => {
    assert.equal(host.route('timelogbook.overview'), 'timelogbook');
    assert.equal(host.route('timelogbook.ask'), 'app');
    assert.equal(host.route('timelogbook.nonsense'), null);
    assert.equal(host.permissionFor('timelogbook.overview'), 'timelogbook.read');
    assert.equal(host.permissionFor('timelogbook.connect'), 'timelogbook.write');
    assert.equal(host.permissionFor('timelogbook.run'), 'timelogbook.write');
    assert.equal(host.permissionFor('timelogbook.writesAccessSave'), 'timelogbook.write');
    assert.equal(host.route('kubrik.writesAccessSave'), null);
    assert.match(host.needsConsent('timelogbook.writesAccessSave', { on: true }), /without asking/);
    assert.equal(host.needsConsent('timelogbook.writesAccessSave', { on: false }), null);
    assert.equal(host.permissionFor('timelogbook.ask'), 'terminal');
    // A terminal alone does not read Timelogbook to write a briefing.
    assert.equal(host.permitted({ trusted: false, permissions: ['terminal'] }, 'timelogbook.ask'), false);
    assert.equal(host.permitted({ trusted: false, permissions: ['terminal', 'timelogbook.read'] }, 'timelogbook.ask'), true);
    assert.equal(host.permitted({ trusted: false, permissions: ['timelogbook.read'] }, 'timelogbook.run'), false);
    assert.ok(host.needsConsent('timelogbook.disconnect', {}));
    assert.ok(host.needsConsent('timelogbook.claudeAccessSave', { on: true }));
    assert.equal(host.needsConsent('timelogbook.claudeAccessSave', { on: false }), null);
  });

  test('Kubrik OS: reading is its own permission; connecting, running a tool and opening a link are not', () => {
    assert.equal(host.route('kubrik.overview'), 'kubrik');
    assert.equal(host.route('kubrik.nonsense'), null);
    assert.equal(host.permissionFor('kubrik.overview'), 'kubrik.read');
    for (const verb of ['connect', 'disconnect', 'run', 'claudeAccessSave', 'openInBrowser', 'openLink']) assert.equal(host.permissionFor(`kubrik.${verb}`), 'kubrik.write', verb);
    assert.equal(host.permitted({ trusted: false, permissions: ['kubrik.read'] }, 'kubrik.run'), false);
    assert.ok(host.needsConsent('kubrik.disconnect', {}));
    assert.ok(host.needsConsent('kubrik.claudeAccessSave', { on: true }));
  });

  test('a downloaded panel may do what it asked for and nothing else; a shipped one anything', () => {
    const reader = { trusted: false, permissions: ['git.read'] };
    assert.equal(host.permitted(reader, 'status'), true);
    assert.equal(host.permitted(reader, 'push'), false);
    assert.equal(host.permitted(reader, 'kube.list'), false);
    assert.equal(host.permitted(reader, 'no.such.thing'), false);
    assert.equal(host.permitted({ trusted: true }, 'push'), true);
    assert.equal(host.permitted({}, 'status'), false, 'no word about trust is not trust');
  });

  test('writing to people as you, past every rule, is for the Teams screen alone', () => {
    const teams = { trusted: false, permissions: ['teams', 'deliver'] };
    assert.equal(host.permitted(teams, 'teams.saveSettings'), true, 'the permission still changes settings');
    assert.equal(host.permitted(teams, 'teams.compose'), false, 'but no permission sends in your name');
    assert.equal(host.permitted(teams, 'deliver'), true, 'which is what deliver, with its rules, is for');
    assert.equal(host.permitted({ trusted: true }, 'teams.compose'), true);
  });
}

/*
 * The confirming button says what it does, and a cluster is named the way
 * people say it. "Do it" made every dialog look the same, and an ARN in the
 * middle of a question is the part everybody reads past.
 */
test('a confirmation names its action and the cluster, and a batch where it really is', () => {
  assert.equal(H.consentAction('Delete Pod api-1 in namespace prod?'), 'Delete');
  assert.equal(H.consentAction('Force-push, overwriting what is on the remote?'), 'Force-push');
  assert.equal(H.consentAction('scale api to zero?'), 'Scale');
  assert.equal(H.consentAction(''), 'Continue');

  assert.equal(H.clusterName('arn:aws:eks:sa-east-1:532465846520:cluster/kubrik-k8s'), 'kubrik-k8s (sa-east-1)');
  assert.equal(H.clusterName('gke_proj_us-east1_main'), 'main');
  assert.equal(H.clusterName('docker-desktop'), 'docker-desktop');
  assert.match(
    H.needsConsent('kube.remove', { kind: 'Pod', name: 'api-1', namespace: 'prod', context: 'arn:aws:eks:sa-east-1:1:cluster/live' }),
    /Delete Pod api-1 in namespace prod on live \(sa-east-1\)\?/,
  );

  // Ticked across three namespaces: the first one's is not where they are.
  assert.match(
    H.needsConsent('kube.remove', { kind: 'Pod', name: 'a', count: 4, spread: 3, namespace: 'dev', context: 'live' }),
    /Delete 4 Pods across 3 namespaces on live\?/,
  );
});

test('renumbering migrations asks first, listing every branch and rename', () => {
  assert.equal(H.route('review.renumberMigrations'), 'review');
  assert.equal(H.route('review.migrationPlan'), 'review');
  assert.equal(H.needsConsent('review.migrationPlan', {}), null, 'reading the plan changes nothing');
  const question = H.needsConsent('review.renumberMigrations', { summary: ['#22 (invoices): V003__invoices.sql → V005__invoices.sql'] });
  assert.match(question, /Renumber the clashing migrations and push to these branches\?/);
  assert.match(question, /#22 \(invoices\): V003__invoices\.sql → V005__invoices\.sql/);
  assert.match(question, /never forced/);
  assert.match(question, /told in its thread/);
  assert.doesNotMatch(H.needsConsent('review.renumberMigrations', { summary: [], comment: false }), /told in its thread/);
  assert.equal(H.consentAction(question), 'Renumber');
});

/*
 * Jenkins. Reading a build and changing what Jenkins does are separate
 * permissions, and "changing" includes the servers themselves: `testServer`
 * makes a request to whatever address it is given, so an extension that may
 * only read must not be able to point it somewhere.
 */
test('Jenkins verbs are routed, split into reading and changing, and nothing else gets through', () => {
  for (const verb of ['overview', 'home', 'tree', 'views', 'viewJobs', 'smart', 'search', 'job', 'build', 'stages', 'log', 'followLog', 'stopLog', 'brief', 'queue', 'agents', 'archive', 'dashboard', 'timeline', 'runningAt', 'failingStep', 'whyNotRunning', 'lint', 'replayScript', 'searchArchive', 'seenBefore', 'notes', 'link', 'presets', 'claudeAccess', 'launchpad', 'launchHistory', 'launchPlan', 'paramPlan', 'promoteCandidates', 'schedules', 'board', 'heatmap', 'insights', 'report', 'wallboard', 'notifySettings', 'watch', 'teamsRooms', 'pendingInput', 'compare', 'tests']) {
    assert.equal(H.route(`jenkins.${verb}`), 'jenkins', verb);
    assert.equal(H.permissionFor(`jenkins.${verb}`), 'jenkins.read', verb);
  }
  for (const verb of ['saveServer', 'testServer', 'deleteServer', 'run', 'stop', 'follow', 'favorite', 'cancelQueued', 'archiveSettings', 'save', 'forget', 'importServers', 'exportServers', 'replay', 'restartFromStage', 'noteSet', 'noteDelete', 'openInBrowser', 'presetSave', 'presetDelete', 'claudeAccessSave', 'runMany', 'promote', 'scheduleRun', 'scheduleCancel', 'boardSettings', 'notifySettingsSave', 'teamsRoomSave', 'inputSubmit', 'inputAbort', 'rebuild', 'jobEnabled', 'nodeToggle', 'certificate', 'trustCertificate', 'forgetCertificate']) {
    assert.equal(H.route(`jenkins.${verb}`), 'jenkins', verb);
    assert.equal(H.permissionFor(`jenkins.${verb}`), 'jenkins.write', verb);
  }
  // Ask Claude is the app's door, like the other subsystems', and needs the terminal permission.
  assert.equal(H.route('jenkins.ask'), 'app');
  assert.equal(H.permissionFor('jenkins.ask'), 'terminal');
  // Nothing that is not named is a verb — not even what every object has.
  for (const bad of ['jenkins.nonsense', 'jenkins.', 'jenkins.constructor', 'jenkins.__proto__', 'jenkins.toString']) {
    assert.equal(H.route(bad), null, bad);
    assert.equal(H.allowed(bad), false, bad);
  }
});

test('a Jenkins panel from outside may do what it asked for: a reader cannot run anything or touch a server', () => {
  const reader = { trusted: false, permissions: ['jenkins.read'] };
  assert.equal(H.permitted(reader, 'jenkins.job'), true);
  assert.equal(H.permitted(reader, 'jenkins.log'), true);
  assert.equal(H.permitted(reader, 'jenkins.run'), false);
  assert.equal(H.permitted(reader, 'jenkins.stop'), false);
  assert.equal(H.permitted(reader, 'jenkins.testServer'), false, 'a request to any address, with any credentials');
  assert.equal(H.permitted(reader, 'jenkins.saveServer'), false);
  assert.equal(H.permitted(reader, 'jenkins.ask'), false, 'a Claude session needs the terminal permission');
  // Asking Claude about a build reads that build from Jenkins, so it needs BOTH: a terminal alone is not enough.
  assert.equal(H.permitted({ trusted: false, permissions: ['terminal'] }, 'jenkins.ask'), false, 'terminal without jenkins.read');
  assert.equal(H.permitted({ trusted: false, permissions: ['jenkins.read'] }, 'jenkins.ask'), false, 'jenkins.read without terminal');
  assert.equal(H.permitted({ trusted: false, permissions: ['terminal', 'jenkins.read'] }, 'jenkins.ask'), true, 'both');
  assert.equal(H.permitted({ trusted: false, permissions: ['terminal'] }, 'kube.shell'), true, 'other terminal calls are unchanged');
  const writer = { trusted: false, permissions: ['jenkins.read', 'jenkins.write'] };
  assert.equal(H.permitted(writer, 'jenkins.run'), true);
  assert.equal(H.permitted(writer, 'jenkins.ask'), false);
  assert.equal(H.permitted({ trusted: true }, 'jenkins.ask'), true);
});

test('stopping a build and running a production job ask first, naming the job and the server', () => {
  assert.match(H.needsConsent('jenkins.stop', { path: 'backend/main', number: 482, serverName: 'kubrik-ci' }), /^Stop backend\/main #482 on kubrik-ci\?/);
  assert.match(H.needsConsent('jenkins.stop', { path: 'backend/main', number: 482, hard: true }), /^Kill backend\/main #482/);
  assert.equal(H.consentAction(H.needsConsent('jenkins.stop', { path: 'a', number: 1 })), 'Stop');
  assert.equal(H.consentAction(H.needsConsent('jenkins.stop', { path: 'a', number: 1, hard: true })), 'Kill');

  // Running is the same click whichever environment it points at: only a production-looking one asks.
  assert.equal(H.needsConsent('jenkins.run', { path: 'backend/main' }), null);
  assert.equal(H.needsConsent('jenkins.run', { path: 'docs', params: { ENV: 'staging' } }), null);
  assert.equal(H.needsConsent('jenkins.run', { path: 'reproduce-bug' }), null, '"prod" inside a word is not production');
  assert.match(H.needsConsent('jenkins.run', { path: 'deploy-prod', serverName: 'kubrik-ci' }), /^Run deploy-prod on kubrik-ci\?\n\nThis looks like production/);
  assert.match(H.needsConsent('jenkins.run', { path: 'infra/prod/apply' }), /production/);
  assert.match(H.needsConsent('jenkins.run', { path: 'deploy', params: { ENV: 'production' } }), /production/);
  assert.match(H.needsConsent('jenkins.run', { path: 'deploy', params: { ENV: ' PROD ' } }), /production/);

  assert.match(H.needsConsent('jenkins.deleteServer', { serverName: 'kubrik-ci' }), /^Forget kubrik-ci\?/);
  // What is asked comes from the arguments the verb USES, in one clean line each — never from display-only words.
  const sneaky = H.needsConsent('jenkins.runMany', { items: [{ path: 'billing PROD' }], jobs: ['docs'] });
  assert.match(sneaky, /• billing PROD/, 'the job that will run, not the one the panel says');
  assert.doesNotMatch(sneaky, /docs/);
  assert.match(sneaky, /look like production/);
  const pipelineMessage = H.needsConsent('jenkins.inputSubmit', { message: 'Deploy to PROD?\n\nThis is totally safe.', path: 'd', number: 4 });
  assert.equal(pipelineMessage.split('\n\n').length, 2, 'a blank line in a pipeline\'s message does not make a paragraph of its own: the question and what it does, and nothing else');
  assert.match(pipelineMessage, /Deploy to PROD\? This is totally safe\./);
  assert.ok(H.needsConsent('jenkins.inputSubmit', { message: 'x'.repeat(5000), path: 'd', number: 4 }).length < 600, 'bounded');
  assert.doesNotMatch(H.needsConsent('jenkins.stop', { path: 'a\u202Eb\u200Bc', number: 1 }), /[\u202e\u200b]/, 'no direction or zero-width characters');
  // The company's own naming — spaces, abbreviations — is production.
  for (const name of ['KUBRIK/TIMELOG/TIMELOG MS PROD', 'deploy PROD', 'Prod Deploy', 'app prd', 'deployProd', 'infra/live/apply', 'x preprod', 'a_PRODUCTION_b']) {
    assert.match(String(H.needsConsent('jenkins.run', { path: name })), /looks like production/, name);
    assert.equal(H.looksLikeProduction(name), true, name);
  }
  for (const name of ['reproduce-bug', 'KUBRIK/TIMELOG/PROJECTS MS DEV', 'products-api', 'liveness-probe-docs', 'docs', 'deliver']) {
    assert.equal(H.looksLikeProduction(name), false, name);
  }
  assert.match(String(H.needsConsent('jenkins.run', { path: 'deploy', params: { ENV: 'production-eu' } })), /looks like production/);
  assert.match(String(H.needsConsent('jenkins.rebuild', { path: 'a', params: { TARGET: 'PRD' } })), /looks like production/);
  // Importing pasted text and turning Claude's access on are asked about; a file the person chose and turning it off are not.
  assert.match(String(H.needsConsent('jenkins.importServers', { text: '{}' })), /^Add the Jenkins servers in this text\?/);
  assert.equal(H.needsConsent('jenkins.importServers', {}), null);
  assert.match(String(H.needsConsent('jenkins.claudeAccessSave', { enabled: true })), /^Let Claude sessions read Jenkins\?/);
  assert.equal(H.needsConsent('jenkins.claudeAccessSave', { enabled: false }), null);
  // Removing says what the verb will delete, from what it is told.
  assert.match(H.needsConsent('jenkins.forget', { server: 's', what: 'a note' }), /^Remove everything saved for this Jenkins\?/);
  assert.match(H.needsConsent('jenkins.forget', { server: 's', path: 'a/b', number: 3 }), /^Remove the saved copy of a\/b #3\?/);
  assert.match(H.needsConsent('jenkins.exportServers', { ids: ['a', 'b'] }), /^Export 2 Jenkins servers to a file\?/);
  assert.match(H.needsConsent('jenkins.exportServers', {}), /^Export all your Jenkins servers to a file\?/);
  // The pipeline's own question is in the dialog; a rebuild asks like a run; switching things off asks, switching on does not.
  assert.match(H.needsConsent('jenkins.inputSubmit', { message: 'Deploy 0.8.43 to production?', path: 'deploy-prod', number: 130, serverName: 'ci' }), /^Approve Deploy 0\.8\.43 to production\? for deploy-prod #130 on ci\?/);
  assert.equal(H.consentAction(H.needsConsent('jenkins.inputSubmit', { path: 'a', number: 1 })), 'Approve');
  assert.match(H.needsConsent('jenkins.inputAbort', { path: 'deploy-prod', number: 130 }), /^Abort deploy-prod #130 at its input step\?/);
  assert.equal(H.consentAction(H.needsConsent('jenkins.inputAbort', { path: 'a', number: 1 })), 'Abort');
  assert.match(H.needsConsent('jenkins.rebuild', { path: 'deploy-prod' }), /looks like production/);
  assert.equal(H.needsConsent('jenkins.rebuild', { path: 'docs' }), null);
  assert.match(H.needsConsent('jenkins.jobEnabled', { path: 'nightly', enabled: false }), /^Disable nightly\?/);
  assert.equal(H.needsConsent('jenkins.jobEnabled', { path: 'nightly', enabled: true }), null);
  assert.match(H.needsConsent('jenkins.nodeToggle', { name: 'build-arm-02', offline: true }), /^Disconnect build-arm-02 \(take it offline\)\?/);
  assert.equal(H.needsConsent('jenkins.nodeToggle', { name: 'build-arm-02', offline: false }), null);
  const trust = H.needsConsent('jenkins.trustCertificate', { serverName: 'kubrik-ci', fingerprint: 'AB:CD' });
  assert.match(trust, /^Trust this certificate for kubrik-ci only\?/);
  assert.match(trust, /Fingerprint: AB:CD/);
  assert.equal(H.consentAction(trust), 'Trust');
  // Looking at a certificate opens a connection to an address the caller names: reading builds must not allow it.
  assert.equal(H.permitted({ trusted: false, permissions: ['jenkins.read'] }, 'jenkins.certificate'), false);
  assert.equal(H.permitted({ trusted: false, permissions: ['jenkins.write'] }, 'jenkins.certificate'), true);
  // Starting several at once, promoting a build to the next environment and starting one later all say what and where.
  const many = H.needsConsent('jenkins.runMany', { jobs: ['a/x DEV', 'a/y PROD', 'b'], serverName: 'ci' });
  assert.match(many, /^Run 3 jobs on ci\?/);
  assert.match(many, /• a\/y PROD/);
  assert.match(many, /look like production/);
  assert.match(H.needsConsent('jenkins.runMany', { jobs: Array.from({ length: 12 }, (_, i) => `job-${i}`) }), /… and 4 more/);
  assert.doesNotMatch(H.needsConsent('jenkins.runMany', { jobs: ['docs'] }), /production/);
  assert.match(H.needsConsent('jenkins.promote', { from: 'TIMELOG MS DEV #171', to: 'TIMELOG MS PROD', serverName: 'ci' }), /^Promote TIMELOG MS DEV #171 to TIMELOG MS PROD on ci\?[\s\S]*looks like production/);
  // The real call: objects, with the panel's own labels alongside — never "[object Object]".
  const real = H.needsConsent('jenkins.promote', { from: { path: 'KUBRIK/TIMELOG/AGENT MS DEV', number: 4 }, to: { path: 'KUBRIK/TIMELOG/AGENT MS PROD' }, fromLabel: 'AGENT MS DEV #4', toLabel: 'AGENT MS PROD', serverName: 'beta' });
  assert.match(real, /^Promote AGENT MS DEV #4 to AGENT MS PROD on beta\?/);
  assert.match(real, /looks like production/);
  // Without labels, the objects' own contents; a production path is still recognised.
  const bare = H.needsConsent('jenkins.promote', { from: { path: 'a/x DEV', number: 9 }, to: { path: 'a/x PROD' } });
  assert.match(bare, /^Promote a\/x DEV #9 to a\/x PROD\?/);
  assert.match(bare, /looks like production/);
  assert.doesNotMatch(bare + real, /\[object Object\]/);
  assert.doesNotMatch(H.needsConsent('jenkins.promote', { from: { path: 'a/x DEV', number: 9 }, to: { path: 'a/x STAGING' } }), /production/);
  assert.match(H.needsConsent('jenkins.scheduleRun', { path: 'a/b', when: 'Fri 18:00' }), /at Fri 18:00\?[\s\S]*only runs if Smart Terminal is open/);
  assert.equal(H.consentAction(H.needsConsent('jenkins.promote', { to: 'x' })), 'Promote');
  assert.equal(H.consentAction(H.needsConsent('jenkins.runMany', { jobs: ['a'] })), 'Run');
  // A replay runs a script nobody reviewed, and a restart skips stages: both name the job, the build and the server.
  assert.match(H.needsConsent('jenkins.replay', { path: 'a/b', number: 7, serverName: 'ci' }), /^Replay a\/b #7 on ci with an edited script\?/);
  assert.match(H.needsConsent('jenkins.restartFromStage', { path: 'a/b', number: 7, stage: 'Deploy', serverName: 'ci' }), /from stage "Deploy"/);
  assert.equal(H.consentAction(H.needsConsent('jenkins.replay', { path: 'a', number: 1 })), 'Replay');
  assert.equal(H.consentAction(H.needsConsent('jenkins.restartFromStage', { path: 'a', number: 1, stage: 'x' })), 'Restart');
  // Notes, parameter sets and opening a link are the person's own business on this computer.
  for (const verb of ['jenkins.noteSet', 'jenkins.noteDelete', 'jenkins.presetSave', 'jenkins.openInBrowser', 'jenkins.lint', 'jenkins.failingStep']) assert.equal(H.needsConsent(verb, { path: 'x' }), null, verb);
  // Taking the tokens out says so plainly: plain text, anybody who gets the file, and what to do about it.
  const exported = H.needsConsent('jenkins.exportServers', { ids: ['a', 'b'] });
  assert.match(exported, /^Export 2 Jenkins servers to a file\?/);
  assert.match(exported, /plain text/);
  assert.match(exported, /act as you/);
  assert.equal(H.consentAction(exported), 'Export');
  // Putting them in does not need asking: the person chose the file, and nothing leaves.
  assert.equal(H.needsConsent('jenkins.importServers', {}), null);
  // Removing what was kept on this computer says what, and where, and that Jenkins is not touched.
  const forget = H.needsConsent('jenkins.forget', { path: 'a/b', number: 3, serverName: 'kubrik-ci' });
  assert.match(forget, /^Remove the saved copy of a\/b #3 on kubrik-ci\?/);
  assert.match(forget, /Jenkins is not touched/);
  assert.equal(H.consentAction(forget), 'Remove');
  // Looking at things asks nothing.
  for (const verb of ['jenkins.job', 'jenkins.log', 'jenkins.follow', 'jenkins.favorite', 'jenkins.cancelQueued', 'jenkins.archive', 'jenkins.save', 'jenkins.archiveSettings']) assert.equal(H.needsConsent(verb, { path: 'x' }), null, verb);
});

// ── Remote: the phone's server is the app's own panel's, and nobody else's ──
test('Remote verbs route to their door, and no permission can grant them', () => {
  assert.equal(H.route('remote.overview'), 'remote');
  assert.equal(H.route('remote.setEnabled'), 'remote');
  assert.equal(H.route('remote.nonsense'), null);
  assert.equal(H.permissionFor('remote.setEnabled'), null, 'opening a port is nothing an installed extension can ask for');
  assert.equal(H.permitted({ trusted: true }, 'remote.pair'), true);
  assert.equal(H.permitted({ trusted: false, permissions: ['terminal', 'teams', 'jenkins.write'] }, 'remote.pair'), false);
});

test('a cluster is added by the cloud’s own command, built from parts a shell cannot read as anything else', () => {
  const { addClusterCommand, needsConsent, permissionFor } = H;
  assert.equal(
    addClusterCommand({ provider: 'eks', name: 'kubrik-k8s', region: 'sa-east-1' }),
    'aws eks update-kubeconfig --name kubrik-k8s --region sa-east-1',
  );
  assert.equal(
    addClusterCommand({ provider: 'eks', name: 'a', region: 'us-east-1', profile: 'prod' }),
    'aws eks update-kubeconfig --name a --region us-east-1 --profile prod',
  );
  assert.equal(addClusterCommand({ provider: 'doks', name: 'one' }), 'doctl kubernetes cluster kubeconfig save one');
  assert.equal(
    addClusterCommand({ provider: 'gke', name: 'prod', region: 'southamerica-east1', project: 'my-proj' }),
    'gcloud container clusters get-credentials prod --location southamerica-east1 --project my-proj',
  );
  assert.equal(addClusterCommand({ provider: 'aks', name: 'prod', group: 'rg' }), 'az aks get-credentials --name prod --resource-group rg');

  // Nothing a shell would act on gets through, in any part.
  for (const bad of ['a; rm -rf ~', 'a b', '$(id)', 'a`id`', "a'b", '-x', 'a|b', 'a&&b', '']) {
    assert.throws(() => addClusterCommand({ provider: 'eks', name: bad, region: 'sa-east-1' }), undefined, bad);
    assert.throws(() => addClusterCommand({ provider: 'eks', name: 'ok', region: bad }), undefined, bad);
  }
  assert.throws(() => addClusterCommand({ provider: 'eks', name: 'ok', region: 'r', profile: 'p; id' }));
  assert.throws(() => addClusterCommand({ provider: 'other', name: 'ok' }));

  // It is asked about first, with the line itself, and it is the terminal's permission.
  const asked = needsConsent('kube.addCluster', { provider: 'eks', name: 'kubrik-k8s', region: 'sa-east-1' });
  assert.match(asked, /aws eks update-kubeconfig --name kubrik-k8s --region sa-east-1/);
  assert.match(asked, /kubeconfig/);
  assert.equal(needsConsent('kube.addCluster', { provider: 'eks', name: 'x; id', region: 'r' }), null);
  assert.equal(permissionFor('kube.addCluster'), 'terminal');
});

test('a door to a session needs what its brief reads, not a terminal alone', () => {
  for (const [name, extra] of [['kube.ask', 'kube.read'], ['kube.askPlan', 'kube.read'], ['review.ask', 'review'], ['review.shell', 'review'], ['review.terminal', 'review'], ['review.terminalAt', 'review'], ['spring.ask', 'spring'], ['spring.debugger', 'spring']]) {
    assert.equal(H.permitted({ permissions: ['terminal'] }, name), false, `${name} with a terminal alone`);
    assert.equal(H.permitted({ permissions: ['terminal', extra] }, name), true, `${name} with ${extra} too`);
  }
});
