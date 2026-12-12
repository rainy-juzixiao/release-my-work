import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('native config module loading', () => {
    let dir: string;
    const run = (file: string, assertion: string) => execFileSync(process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', `
            import assert from 'node:assert/strict';
            import {loadConfigAsync} from './src/config/reader/index.ts';
            const file = process.argv[1];
            ${assertion}
        `, file], {cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe']});

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), '配置 modules '));
        fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    });
    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

    it.each(['mjs', 'ts', 'js', 'cjs'])('loads a %s module using relative paths, spaces and Unicode', extension => {
        const file = path.join(dir, `配置 file.${extension}`);
        const config = '{"release-type":"rust","pull-request":{"draft":true},versioning:"always-bump-minor"}';
        fs.writeFileSync(file, extension === 'cjs' ? `module.exports = ${config}` : `export default ${config}`);
        run(path.relative(path.resolve(__dirname, '..'), file), `
            const config = await loadConfigAsync(file);
            assert.equal(config.releaseType, 'rust');
            assert.equal(config.pullRequest.draft, true);
            assert.equal(config.versioning, 'always-bump-minor');
        `);
    });

    it.each(['mjs', 'ts'])('validates %s exports before they reach release commands', extension => {
        const file = path.join(dir, `invalid.${extension}`);
        fs.writeFileSync(file, 'export default {github:{draft:"false"}}');
        run(file, `await assert.rejects(loadConfigAsync(file), /config.github.draft: expected boolean/);`);
    });

    it('treats an explicit null default export as empty configuration consistently', () => {
        const file = path.join(dir, 'empty.mjs');
        fs.writeFileSync(file, 'export default null');
        run(file, `assert.equal((await loadConfigAsync(file)).releaseType, 'node');`);
    });
});
