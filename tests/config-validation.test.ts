import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import schema from '../schema/release-my-work-config.json';
import {normalizeConfig} from '#@/config/normalize.js';
import {loadConfig, loadConfigAsync} from '#@/config/reader/index.js';
import {defaultConfig} from '#@/config/definitions.js';
import {computeNextVersion} from '#@/version.js';
import {parseCommit} from '#@/conventional.js';

describe('shared config contract', () => {
    it('accepts the project config and reads colon-containing labels as strings', () => {
        const config = loadConfig(path.resolve(__dirname, '../config.yaml'));
        expect(config.pullRequest.labels).toEqual(['autorelease: pending']);
        expect(config.skipChangelog).toBe(true);
    });

    it('accepts partial configs and isolates defaults between loads', () => {
        const first = normalizeConfig({});
        first.pullRequest.labels.push('local-change');
        first.changelogSections[0].hidden = true;
        expect(normalizeConfig({})).toEqual(defaultConfig);
    });

    it('normalizes aliases at each level without changing user-defined label names', () => {
        const config = normalizeConfig({'release-type': 'rust', pullRequest: {
            'title-pattern': 'chore(${branch}): ${version}', 'release-label': {'my-release': 'done'},
        }, github: {'skip-github-release': true}});
        expect(config.releaseType).toBe('rust');
        expect(config.github.skipGitHubRelease).toBe(true);
        expect(config.pullRequest.releaseLabel['my-release']).toBe('done');
        expect(config.pullRequest.titlePattern).toBe('chore(${branch}): ${version}');
    });

    it.each([
        ['wrong boolean', {'skip-labeling': 'false'}, 'skip-labeling'],
        ['unknown field', {'release-typo': 'node'}, 'release-typo'],
        ['invalid adapter', {'release-type': 'unsupported'}, 'release-type'],
        ['invalid strategy', {versioning: 'anything'}, 'versioning'],
        ['bad depth', {'commit-search-depth': 0}, 'commit-search-depth'],
        ['fractional depth', {'release-search-depth': 1.5}, 'release-search-depth'],
        ['null nested config', {'pull-request': null}, 'pull-request'],
        ['bad labels', {'pull-request': {labels: 'pending'}}, 'labels'],
        ['bad release labels', {'pull-request': {'release-label': 'tagged'}}, 'release-label'],
        ['bad extra file', {'extra-files': [{}]}, 'extra-files[0]'],
        ['empty extra file', {'extra-files': ['  ']}, 'extra-files[0]'],
        ['invalid release', {'release-as': 'tomorrow'}, 'release-as'],
        ['invalid prerelease', {'prerelease-type': 'rc/next'}, 'prerelease-type'],
        ['missing section type', {'changelog-sections': [{section: 'Fixes'}]}, 'type'],
        ['unknown nested field', {github: {typo: true}}, 'github.typo'],
        ['unknown title placeholder', {'pull-request': {'title-pattern': 'chore: ${versoin}'}}, 'title-pattern'],
    ])('rejects %s with the field location', (_, input, field) => {
        expect(() => normalizeConfig(input)).toThrow(field as string);
    });

    it.each([[], 12, true, 'config'])('rejects a non-object config: %j', input => {
        expect(() => normalizeConfig(input)).toThrow('expected an object');
    });

    it('rejects duplicate aliases instead of depending on field order', () => {
        expect(() => normalizeConfig({'release-as': '1.2.3', releaseAs: '2.0.0'})).toThrow('duplicate');
        expect(() => normalizeConfig({github: {'skip-github-release': false, skipGitHubRelease: true}})).toThrow('duplicate');
    });

    it('rejects prototype keys without changing defaults or object prototypes', () => {
        expect(() => normalizeConfig(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow('reserved');
        expect(({} as {polluted?: boolean}).polluted).toBeUndefined();
        expect(normalizeConfig({})).toEqual(defaultConfig);
    });

    it('defaults omitted section visibility to false', () => {
        expect(normalizeConfig({'changelog-sections': [{type: 'fix', section: 'Fixes'}]}).changelogSections)
            .toEqual([{type: 'fix', section: 'Fixes', hidden: false}]);
    });

    it('allows a schema link and keeps it out of runtime config fields', () => {
        expect(normalizeConfig({$schema: './schema/release-my-work-config.json'})).toEqual(defaultConfig);
    });

    it('keeps the schema compatible with sparse nested configs and record labels', () => {
        expect('required' in schema).toBe(false);
        expect('required' in schema.properties['pull-request']).toBe(false);
        expect(schema.properties['pull-request'].properties['release-label'].type).toBe('object');
        expect(schema.properties.versioning.enum).toContain('always-bump-minor');
        expect(schema.properties.versioning.enum).toContain('always-bump-major');
    });
});

describe('format-independent config validation', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-config-')); });
    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

    it.each([
        ['yaml', 'release-type: rust\npull-request:\n  draft: true\n'],
        ['json', '{"release-type":"rust","pull-request":{"draft":true}}'],
        ['toml', 'release-type = "rust"\n[pull-request]\ndraft = true\n'],
        ['cjs', 'module.exports = {"release-type":"rust","pull-request":{draft:true}}'],
    ])('normalizes a %s config', (extension, source) => {
        const file = path.join(dir, `release.${extension}`);
        fs.writeFileSync(file, source);
        const config = loadConfig(file);
        expect(config.releaseType).toBe('rust');
        expect(config.pullRequest.draft).toBe(true);
    });

    it.each([
        ['yaml', 'versioning: typo\n'], ['json', '{"versioning":"typo"}'],
        ['toml', 'versioning = "typo"\n'], ['cjs', 'module.exports = {versioning:"typo"}'],
    ])('rejects unsupported strategies from %s before Git operations', async (extension, source) => {
        const file = path.join(dir, `release.${extension}`);
        fs.writeFileSync(file, source);
        await expect(loadConfigAsync(file)).rejects.toThrow('versioning');
    });
});

describe('fixed version strategies', () => {
    const fix = parseCommit('fix: repair bug', 'abc')!;
    const breaking = parseCommit('feat!: replace API', 'abc')!;
    it.each([
        ['always-bump-patch', '1.2.4'], ['always-bump-minor', '1.3.0'], ['always-bump-major', '2.0.0'],
    ])('%s overrides the conventional bump', (versioning, expected) => {
        expect(computeNextVersion('1.2.3', [breaking], {versioning})?.newVersion).toBe(expected);
    });

    it('does not let pre-major defaults override a fixed major or minor strategy', () => {
        expect(computeNextVersion('0.2.3', [fix], {versioning: 'always-bump-major', bumpMinorPreMajor: true})?.newVersion).toBe('1.0.0');
        expect(computeNextVersion('0.2.3', [fix], {versioning: 'always-bump-minor', bumpPatchForMinorPreMajor: true})?.newVersion).toBe('0.3.0');
    });

    it('keeps prereleases and Release-As consistent with fixed strategies', () => {
        expect(computeNextVersion('1.2.3', [fix], {versioning: 'always-bump-minor', prerelease: true, prereleaseType: 'rc'})?.newVersion).toBe('1.3.0-rc.0');
        expect(computeNextVersion('1.2.3', [fix], {versioning: 'always-bump-major', releaseAs: '3.4.5'})?.newVersion).toBe('3.4.5');
        expect(computeNextVersion('1.2.3', [], {versioning: 'always-bump-major'})).toBeNull();
        expect(() => computeNextVersion('1.2.3', [], {versioning: 'typo', releaseAs: '2.0.0'})).toThrow('Unsupported versioning');
    });
});
