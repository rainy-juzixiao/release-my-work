import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openGit} from '#@/git.js';

const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'src/index.ts');

function runCli(...args: string[]): string {
    return execFileSync(process.execPath, [require.resolve('tsx/cli'), cli, ...args], {
        cwd: root,
        env: {...process.env, GH_TOKEN: '', GITHUB_TOKEN: ''},
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

describe('release regressions', () => {
    let dir: string;
    const git = (...args: string[]): string => execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-regression-'));
        git('init', '--initial-branch=main');
        git('config', 'user.name', 'rainy-juzixiao');
        git('config', 'user.email', 'test@example.com');
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'fixture', version: '1.0.0'}));
        git('add', 'package.json');
        git('commit', '-m', 'chore: initialize fixture');
        git('tag', 'v1.0.0');
        git('commit', '--allow-empty', '-m', 'fix: correct release behavior');
    });

    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

    it('reports the package version', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        expect(runCli('--version').trim()).toBe(pkg.version);
    });

    it('commits the updated version before tagging, leaving unrelated files alone', () => {
        fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep me');
        fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
            version: '1.0.0', lockfileVersion: 3, packages: {'': {version: '1.0.0'}},
        }));
        runCli('bump', '--path', dir);
        expect(JSON.parse(git('show', 'v1.0.1:package.json')).version).toBe('1.0.1');
        expect(JSON.parse(git('show', 'v1.0.1:package-lock.json')).packages[''].version).toBe('1.0.1');
        expect(git('status', '--porcelain')).toBe('?? unrelated.txt');
    });

    it('bump updates extra files and changelog without including pre-staged user work', () => {
        fs.writeFileSync(path.join(dir, 'metadata.json'), '{"version":"1.0.0"}');
        fs.writeFileSync(path.join(dir, 'user.txt'), 'staged user change');
        git('add', 'user.txt');
        const config = path.join(dir, 'release.yaml');
        fs.writeFileSync(config, 'extra-files:\n  - metadata.json\n');
        runCli('bump', '--path', dir, '--config-path', config);
        expect(JSON.parse(git('show', 'v1.0.1:metadata.json')).version).toBe('1.0.1');
        expect(git('show', 'v1.0.1:CHANGELOG.md')).toContain('correct release behavior');
        expect(git('status', '--porcelain')).toContain('A  user.txt');
        expect(git('ls-tree', '--name-only', 'v1.0.1')).not.toContain('user.txt');
    });

    it('does not modify files, commits, or tags in dry-run mode', () => {
        const head = git('rev-parse', 'HEAD');
        const pkg = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
        for (const command of ['bump', 'auto', 'pr', 'release-pr']) {
            runCli(command, '--path', dir, '--dry-run');
        }
        expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe(pkg);
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(git('tag')).toBe('v1.0.0');
    });

    it('auto requires credentials before making changes and never tags an unmerged release', () => {
        const remote = path.join(dir, 'missing-remote.git');
        git('remote', 'add', 'origin', remote);
        const head = git('rev-parse', 'HEAD');
        expect(() => runCli('auto', '--path', dir, '--owner', 'example', '--repo', 'fixture')).toThrow();
        expect(git('tag')).toBe('v1.0.0');
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(git('remote', 'get-url', 'origin')).toBe(remote);
        expect(fs.readFileSync(path.join(dir, '.git/config'), 'utf8')).not.toContain('test-only-token');
    });

    it('uses the configured adapter and version override', () => {
        const config = path.join(dir, 'release.yaml');
        fs.writeFileSync(config, 'release-type: simple\nrelease-as: 2.3.4\ninclude-v-in-tag: false\n');
        runCli('bump', '--path', dir, '--config-path', config);
        expect(git('show', '2.3.4:VERSION')).toBe('2.3.4');
        expect(JSON.parse(git('show', '2.3.4:package.json')).version).toBe('1.0.0');
    });

    it.each([
        ['maven', 'pom.xml', '<project><parent><artifactId>parent</artifactId><version>8.0.0</version></parent><version>1.0.0</version></project>'],
        ['rust', 'Cargo.toml', '# leading comment\n[package]\nname="fixture"\nversion="1.0.0"\n'],
    ])('bump commits the verified version file for %s', (type, file, original) => {
        fs.writeFileSync(path.join(dir, file), original);
        const config = path.join(dir, 'language.yaml');
        fs.writeFileSync(config, `release-type: ${type}\nskip-changelog: true\n`);
        runCli('bump', '--path', dir, '--config-path', config);
        const committed = git('show', `v1.0.1:${file}`);
        expect(committed).toContain('1.0.1');
        expect(committed).not.toContain('1.0.0');
        if (type === 'maven') expect(committed).toContain('<version>8.0.0</version>');
        else expect(committed).toContain('# leading comment');
    });

    it('accepts configuration for publishing before checking credentials', () => {
        const config = path.join(dir, 'missing.yaml');
        try {
            runCli('release-publish', '--path', dir, '--config-path', config);
            throw new Error('Expected missing configuration to fail');
        } catch (error) {
            const stderr = String((error as {stderr?: string}).stderr);
            expect(stderr).toContain('ENOENT');
            expect(stderr).not.toContain('unknown option');
        }
    });

    it('uses configured versions and tag prefixes in a release PR preview', () => {
        const config = path.join(dir, 'release.yaml');
        fs.writeFileSync(config, 'release-as: 2.0.0-rc.1\ninclude-v-in-tag: false\npull-request:\n  title-pattern: "chore(${branch?}): ${version}"\n');
        const preview = runCli('release-pr', '--path', dir, '--owner', 'example', '--repo', 'fixture',
            '--config-path', config, '--dry-run');
        expect(preview).toContain('release-my-work--branches--main');
        expect(preview).toContain('chore(main): 2.0.0-rc.1');
        expect(preview).toContain('`2.0.0-rc.1`');
        expect(preview).not.toContain('`v2.0.0-rc.1`');
    });

    it('keeps authentication out of repository config on success and failure', async () => {
        git('remote', 'add', 'origin', 'https://github.com/example/fixture.git');
        git('config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: old');
        const before = fs.readFileSync(path.join(dir, '.git/config'), 'utf8');
        const authenticated = openGit(dir, 'test-only-token');
        const headers = await authenticated.raw(['config', '--get-all', 'http.https://github.com/.extraheader']);
        expect(headers.trim().split('\n').at(-1)).toBe(
            `AUTHORIZATION: basic ${Buffer.from('x-access-token:test-only-token').toString('base64')}`,
        );
        await expect(authenticated.raw(['rev-parse', '--verify', 'missing-ref'])).rejects.toThrow();
        expect(fs.readFileSync(path.join(dir, '.git/config'), 'utf8')).toBe(before);
        expect(git('remote', 'get-url', 'origin')).toBe('https://github.com/example/fixture.git');
        expect(git('config', '--get-all', 'http.https://github.com/.extraheader')).toBe('AUTHORIZATION: old');
    });
});
