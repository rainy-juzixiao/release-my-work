import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('legacy pr command uses the managed release lifecycle', () => {
    let temp: string;
    let dir: string;
    const git = (...args: string[]) => execFileSync('git', args, {
        cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    beforeEach(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-manual-pr-'));
        dir = path.join(temp, 'work'); fs.mkdirSync(dir);
        git('init', '--bare', path.join(temp, 'remote.git'));
        git('init', '--initial-branch=main');
        git('config', 'user.name', 'rainy-juzixiao');
        git('config', 'user.email', 'test@example.com');
        fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"1.0.0"}');
        git('add', '.'); git('commit', '-m', 'chore: initialize'); git('tag', 'v1.0.0');
        git('commit', '--allow-empty', '-m', 'fix: release fix');
        git('remote', 'add', 'origin', path.join(temp, 'remote.git'));
        git('push', 'origin', 'main', '--tags');
    });
    afterEach(() => fs.rmSync(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));

    it.each([false, true])('adds only pending labels and honors skip-labeling=%s', skip => {
        const config = path.join(temp, 'config.yaml');
        fs.writeFileSync(config, `skip-labeling: ${skip}\nskip-changelog: true\n`);
        const head = git('rev-parse', 'HEAD');
        execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
            import assert from 'node:assert/strict';
            import {prAction} from './src/command/pull_request.ts';
            const calls = [];
            globalThis.fetch = async (url, options) => {
                const route = new URL(String(url)).pathname;
                const method = options?.method ?? 'GET';
                const body = options?.body === undefined ? undefined : JSON.parse(options.body);
                calls.push({route, method, body});
                let data;
                if (route.endsWith('/pulls') && method === 'GET') data = [];
                else if (route.endsWith('/pulls') && method === 'POST') data = {number:42,html_url:'https://example.test/pull/42'};
                else if (route.endsWith('/issues/42/labels') && method === 'POST') data = [];
                else throw new Error('Unexpected mocked request: '+method+' '+route);
                return new Response(JSON.stringify(data), {status:200,headers:{'content-type':'application/json'}});
            };
            await prAction({path:process.argv[1],configPath:process.argv[2],owner:'example',repo:'fixture',token:'test-token'});
            assert.equal(process.exitCode ?? 0, 0);
            const create = calls.find(call=>call.method==='POST'&&call.route.endsWith('/pulls'));
            assert.equal(create.body.head,'release-my-work--branches--main');
            const labels = calls.filter(call=>call.route.endsWith('/labels'));
            assert.equal(labels.length, ${skip ? 0 : 1});
            if (labels.length) assert.deepEqual(labels[0].body.labels,['autorelease: pending']);
            assert.ok(!labels.some(call=>call.body.labels.includes('autorelease: tagged')));
        `, dir, config], {cwd: path.resolve(__dirname, '..'), env: {...process.env, GH_TOKEN: '', GITHUB_TOKEN: ''},
            stdio: ['ignore', 'pipe', 'pipe']});
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(git('tag')).toBe('v1.0.0');
        expect(git('status', '--porcelain')).toBe('');
    });
});
