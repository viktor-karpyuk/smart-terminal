const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectStructure, readPom } = require('../electron/project-structure.js');

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-'));
  fs.mkdirSync(path.join(root, 'api/src/main/java'), { recursive: true });
  fs.mkdirSync(path.join(root, 'api/src/test/java'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'pom.xml'),
    '<project><groupId>a</groupId><artifactId>all</artifactId><version>1</version><packaging>pom</packaging><modules><module>api</module><!-- <module>old</module> --></modules></project>',
  );
  fs.writeFileSync(
    path.join(root, 'api/pom.xml'),
    '<project><parent><groupId>a</groupId><artifactId>all</artifactId><version>1</version></parent><artifactId>api</artifactId><properties><java.version>21</java.version></properties><dependencies><dependency><groupId>g</groupId><artifactId>x</artifactId><version>2</version><scope>test</scope></dependency></dependencies></project>',
  );
  return root;
}

test('pom.xml: modules (not the commented ones), java version, dependencies, parent', () => {
  const root = tree();
  const top = readPom(path.join(root, 'pom.xml'));
  assert.deepEqual(top.modules, ['api']);
  assert.equal(top.packaging, 'pom');
  const api = readPom(path.join(root, 'api/pom.xml'));
  assert.equal(api.artifactId, 'api');
  assert.equal(api.groupId, 'a');
  assert.equal(api.javaVersion, '21');
  assert.equal(api.parent, 'a:all:1');
  assert.deepEqual(api.dependencies, [{ groupId: 'g', artifactId: 'x', version: '2', scope: 'test' }]);
});

test('project structure: modules found, marks and SDKs kept, recents remembered', () => {
  const root = tree();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-data-'));
  const ps = new ProjectStructure({ dataDir: data });
  const modules = ps.modules(root);
  assert.deepEqual(modules.map((m) => m.relative).sort(), ['.', 'api']);
  assert.deepEqual(modules.find((m) => m.relative === 'api').roots, { 'src/main/java': 'sources', 'src/test/java': 'tests' });
  ps.set(root, { sdk: '/jdk/21', marks: { 'api/generated': 'excluded', '../escape': 'excluded' }, moduleSdk: { api: '/jdk/17' } });
  assert.deepEqual(ps.get(root).marks, { 'api/generated': 'excluded' });
  assert.equal(ps.sdkFor(root, path.join(root, 'api')), '/jdk/17');
  assert.equal(ps.sdkFor(root, root), '/jdk/21');
  ps.set(root, { marks: { 'api/generated': null } });
  assert.deepEqual(ps.get(root).marks, {});
  assert.equal(new ProjectStructure({ dataDir: data }).get(root).sdk, '/jdk/21');
  ps.remember(path.join(root, 'pom.xml'), 'all');
  assert.equal(ps.recents()[0].name, 'all');
  assert.equal(ps.buildFileIn(root), path.join(root, 'pom.xml'));
});

test('a build-configs project: modules beside it, versions resolved, module dependencies, missing modules', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-side-'));
  const build = path.join(base, 'build');
  for (const dir of ['build', 'common', 'agent-ms/src/main/java']) fs.mkdirSync(path.join(base, dir), { recursive: true });
  fs.writeFileSync(
    path.join(build, 'pom.xml'),
    `<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.4</version></parent>
     <groupId>tl</groupId><artifactId>timelog-build</artifactId><version>2.1.0</version><packaging>pom</packaging>
     <properties><java.version>21</java.version><mapstruct.version>1.6.2</mapstruct.version></properties>
     <modules><module>../common</module><module>../agent-ms</module><module>../gone-ms</module></modules>
     <dependencyManagement><dependencies><dependency><groupId>org.mapstruct</groupId><artifactId>mapstruct</artifactId><version>\${mapstruct.version}</version></dependency></dependencies></dependencyManagement></project>`,
  );
  fs.writeFileSync(path.join(base, 'common/pom.xml'), '<project><parent><groupId>tl</groupId><artifactId>timelog-build</artifactId><version>2.1.0</version></parent><artifactId>common</artifactId><version>2.5.3</version></project>');
  fs.writeFileSync(
    path.join(base, 'agent-ms/pom.xml'),
    `<project><parent><groupId>tl</groupId><artifactId>timelog-build</artifactId><version>2.1.0</version></parent><artifactId>agent-ms</artifactId><version>2.1</version>
     <dependencies>
       <dependency><groupId>tl</groupId><artifactId>common</artifactId><version>2.5.3</version></dependency>
       <dependency><groupId>org.mapstruct</groupId><artifactId>mapstruct</artifactId></dependency>
       <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
     </dependencies></project>`,
  );
  const ps = new ProjectStructure({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ps-data-')) });
  const found = ps.project(build);
  assert.deepEqual(found.modules.map((m) => m.relative).sort(), ['.', '../agent-ms', '../common']);
  assert.deepEqual(found.missing.map((one) => one.name), ['../gone-ms']);
  const agent = found.modules.find((m) => m.relative === '../agent-ms');
  assert.equal(agent.javaVersion, '21');
  assert.equal(agent.springBoot, '3.3.4');
  assert.equal(agent.parentModule, '.');
  const libs = Object.fromEntries(agent.libraries.map((lib) => [lib.artifactId, lib]));
  assert.equal(libs.common.module, '../common');
  assert.equal(libs.mapstruct.version, '1.6.2');
  assert.equal(libs.mapstruct.managedBy, 'timelog-build');
  assert.equal(libs['spring-boot-starter-web'].managedBy, 'spring-boot');
  assert.equal(agent.output.artifact, 'target/agent-ms-2.1.jar');
  // A mark inside a module beside the project is kept; one anywhere else outside it is not.
  ps.set(build, { marks: { '../agent-ms/generated': 'excluded', '../elsewhere/x': 'excluded' }, moduleLevel: { '../agent-ms': '17' } });
  assert.deepEqual(ps.get(build).marks, { '../agent-ms/generated': 'excluded' });
  assert.deepEqual(ps.get(build).moduleLevel, { '../agent-ms': '17' });
});
