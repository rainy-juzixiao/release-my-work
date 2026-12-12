/**
 * MIT License
 *
 * Copyright (c) 2026 rainy-juzixiao
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';

import {
    loadConfigFromYaml,
    defaultConfig,
} from '#@/config/index.js';

const fixturesDir = path.join(__dirname, 'fixtures');

const fixturePath = (name: string): string => path.join(fixturesDir, name);

/** Build a temporary YAML fixture, run `fn`, then clean it up. */
function withTempYaml(content: string, fn: (p: string) => void): void {
    const tmp = path.join(fixturesDir, `__tmp_${Date.now()}.yaml`);
    try {
        fs.writeFileSync(tmp, content, 'utf-8');
        fn(tmp);
    } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
}

describe('defaultConfig', () => {
    it('should have expected top-level values', () => {
        expect(defaultConfig.releaseType).toBe('node');
        expect(defaultConfig.packageName).toBe('release-my-work');
        expect(defaultConfig.includeVInTag).toBe(true);
        expect(defaultConfig.versioning).toBe('default');
        expect(defaultConfig.bumpMinorPreMajor).toBe(true);
        expect(defaultConfig.bumpPatchForMinorPreMajor).toBe(false);
        expect(defaultConfig.releaseAs).toBe('');
        expect(defaultConfig.prerelease).toBe(false);
        expect(defaultConfig.prereleaseType).toBe('');
        expect(defaultConfig.changelogPath).toBe('CHANGELOG.md');
        expect(defaultConfig.changelogType).toBe('default');
        expect(defaultConfig.changelogHost).toBe('https://github.com');
        expect(defaultConfig.extraFiles).toEqual([]);
        expect(defaultConfig.releaseSearchDepth).toBe(400);
        expect(defaultConfig.commitSearchDepth).toBe(500);
        expect(defaultConfig.sequentialCalls).toBe(false);
        expect(defaultConfig.skipLabeling).toBe(false);
    });

    it('should have 11 changelog sections', () => {
        expect(defaultConfig.changelogSections).toHaveLength(12);
    });

    it('should have default pullRequest config', () => {
        expect(defaultConfig.pullRequest.titlePattern).toBe(
            'chore${scope}: ${version}',
        );
        expect(defaultConfig.pullRequest.header).toBe('');
        expect(defaultConfig.pullRequest.footer).toBe('');
        expect(defaultConfig.pullRequest.draft).toBe(false);
        expect(defaultConfig.pullRequest.labels).toEqual([
            'autorelease: pending',
        ]);
        expect(defaultConfig.pullRequest.releaseLabel).toEqual({
            autorelease: 'tagged',
        });
        expect(defaultConfig.pullRequest.skipLabel).toBe('');
        expect(defaultConfig.pullRequest.date).toBe(true);
    });

    it('should have default github config', () => {
        expect(defaultConfig.github.fork).toBe(false);
        expect(defaultConfig.github.draft).toBe(false);
        expect(defaultConfig.github.prerelease).toBe(false);
        expect(defaultConfig.github.skipGitHubRelease).toBe(false);
        expect(defaultConfig.github.signoff).toBe('');
    });
});

describe('loadConfigFromYaml', () => {
    it('should return a complete ReleaseConfig from a valid YAML file', () => {
        const config = loadConfigFromYaml(fixturePath('valid-config.yaml'));
        expect(config).toBeDefined();
        expect(typeof config).toBe('object');
    });

    it('should override defaults for camelCase keys present in the YAML', () => {
        const config = loadConfigFromYaml(fixturePath('valid-config.yaml'));

        expect(config.versioning).toBe('always-bump-patch');
        expect(config.prerelease).toBe(true);

        expect(config.github.fork).toBe(true);
        expect(config.github.draft).toBe(true);
        expect(config.github.prerelease).toBe(true);
        expect(config.github.signoff).toBe('Test Bot <bot@example.com>');
    });

    it('should apply kebab-case configuration keys', () => {
        const config = loadConfigFromYaml(fixturePath('valid-config.yaml'));

        expect(config.releaseType).toBe('node');
        expect(config.packageName).toBe('my-package');
        expect(config.includeVInTag).toBe(false);
        expect(config.bumpMinorPreMajor).toBe(false);
        expect(config.bumpPatchForMinorPreMajor).toBe(true);
        expect(config.releaseAs).toBe('2.0.0');
        expect(config.prereleaseType).toBe('rc');
        expect(config.changelogPath).toBe('CHANGES.md');
        expect(config.changelogType).toBe('github');
        expect(config.changelogHost).toBe('https://git.example.com');
        expect(config.extraFiles).toEqual(['README.md', 'package.json']);
        expect(config.releaseSearchDepth).toBe(100);
        expect(config.commitSearchDepth).toBe(200);
        expect(config.sequentialCalls).toBe(true);
        expect(config.skipLabeling).toBe(true);
    });

    it('should apply nested pull-request configuration', () => {
        const config = loadConfigFromYaml(fixturePath('valid-config.yaml'));

        expect(config.pullRequest.titlePattern).toBe(
            'release: ${version}',
        );
        expect(config.pullRequest.header).toBe("## What's New\n\n");
        expect(config.pullRequest.footer).toBe('---\n');
        expect(config.pullRequest.draft).toBe(true);
        expect(config.pullRequest.labels).toEqual(['release']);
        expect(config.pullRequest.releaseLabel).toEqual({
            autorelease: 'tagged',
            custom: 'shipped',
        });
        expect(config.pullRequest.skipLabel).toBe('wip');
        expect(config.pullRequest.date).toBe(false);
    });

    it('should replace changelog sections from kebab-case configuration', () => {
        const config = loadConfigFromYaml(fixturePath('valid-config.yaml'));

        expect(config.changelogSections).toHaveLength(2);
        expect(config.changelogSections[0]).toEqual({
            type: 'feat',
            section: 'Features',
            hidden: false,
        });
    });

    it('should apply skip-github-release with its GitHub acronym', () => {
        const config = loadConfigFromYaml(fixturePath('valid-config.yaml'));

        expect(config.github.skipGitHubRelease).toBe(true);
    });

    it('should preserve user-defined release label keys with hyphens', () => {
        withTempYaml('pull-request:\n  release-label:\n    my-release: shipped\n', yamlPath => {
            expect(loadConfigFromYaml(yamlPath).pullRequest.releaseLabel['my-release']).toBe('shipped');
        });
    });

    it('should keep defaults when partial YAML does not override them', () => {
        const config = loadConfigFromYaml(fixturePath('partial-config.yaml'));

        expect(config.releaseType).toBe('node');
        expect(config.packageName).toBe('partial-pkg');
        expect(config.bumpMinorPreMajor).toBe(true);
        expect(config.pullRequest.labels).toEqual(['autorelease: pending']);
    });

    it('should override for camelCase keys in partial YAML', () => {
        const config = loadConfigFromYaml(fixturePath('partial-config.yaml'));

        expect(config.github.fork).toBe(true);
        expect(config.github.draft).toBe(false);
        expect(config.github.signoff).toBe('');
    });

    it('should return default config when YAML resolves to null', () => {
        withTempYaml('null\n', (yamlPath) => {
            const config = loadConfigFromYaml(yamlPath);
            expect(config).toEqual(defaultConfig);
        });
    });

    it('should return default config when YAML resolves to undefined (~)', () => {
        withTempYaml('~\n', (yamlPath) => {
            const config = loadConfigFromYaml(yamlPath);
            expect(config).toEqual(defaultConfig);
        });
    });

    it('should throw when YAML content is empty', () => {
        withTempYaml('', (yamlPath) => {
            expect(() => loadConfigFromYaml(yamlPath)).toThrow();
        });
    });

    it('should throw when YAML contains only comments', () => {
        withTempYaml('# just a comment\n# another comment\n', (yamlPath) => {
            expect(() => loadConfigFromYaml(yamlPath)).toThrow();
        });
    });

    it('should throw when the YAML file does not exist', () => {
        expect(() =>
            loadConfigFromYaml(fixturePath('__does_not_exist.yaml')),
        ).toThrow();
    });

    it('should throw for malformed YAML content', () => {
        expect(() =>
            loadConfigFromYaml(fixturePath('invalid.yaml')),
        ).toThrow();
    });

    it('should throw when path is a directory', () => {
        expect(() => loadConfigFromYaml(fixturesDir)).toThrow();
    });
});
