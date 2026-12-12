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
import * as fs from 'node:fs';
import * as yaml from 'js-yaml';

import { deepMerge } from '#@/utils/deep-merge.js';
import { defaultConfig, type ReleaseConfig } from '#@/config';

/** Normalize known YAML field names while preserving user-defined label keys. */
function normalizeKeys(value: Record<string, unknown>, defaults: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value)) {
        const camel = key === 'skip-github-release'
            ? 'skipGitHubRelease'
            : key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
        const field = Object.prototype.hasOwnProperty.call(defaults, camel) ? camel : key;
        const nestedDefaults = defaults[field];
        result[field] = field !== 'releaseLabel' && raw !== null && typeof raw === 'object'
            && !Array.isArray(raw) && nestedDefaults !== null && typeof nestedDefaults === 'object'
            && !Array.isArray(nestedDefaults)
            ? normalizeKeys(raw as Record<string, unknown>, nestedDefaults as Record<string, unknown>)
            : raw;
    }
    return result;
}

/**
 * Load a YAML configuration file and merge it with the built-in defaults.
 *
 * Both kebab-case keys (matching `config.yaml`) and camelCase keys are
 * accepted. User-defined keys inside release-label are preserved.
 *
 * @param yamlPath  Path to the YAML file on disk.
 * @returns A complete `ReleaseConfig` with YAML overrides applied.
 */
export function loadConfigFromYaml(yamlPath: string): ReleaseConfig {
    try {
        const fileContent = fs.readFileSync(yamlPath, 'utf-8');

        const parsed = yaml.load(fileContent) as Record<string, unknown> | null | undefined;
        const yamlConfig = parsed == null ? undefined
            : normalizeKeys(parsed, defaultConfig as unknown as Record<string, unknown>);

        return deepMerge(defaultConfig, yamlConfig);
    } catch (error: unknown) {
        console.error(`Error loading YAML config from ${yamlPath}`);
        throw error;
    }
}
