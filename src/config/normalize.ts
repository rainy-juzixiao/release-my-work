import semver from 'semver';
import schema from '../../schema/release-my-work-config.json';
import {defaultConfig, type ReleaseConfig} from './definitions.js';
import {deepMerge} from '#@/utils/deep-merge.js';

interface ConfigSchema {
    type: string;
    enum?: unknown[];
    minimum?: number;
    minLength?: number;
    default?: unknown;
    properties?: Record<string, ConfigSchema>;
    items?: ConfigSchema;
    required?: string[];
    additionalProperties?: boolean | ConfigSchema;
}

function canonicalKey(key: string): string {
    return key === 'skip-github-release' ? 'skipGitHubRelease'
        : key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function invalid(field: string, reason: string): never {
    throw new Error(`Invalid config at ${field}: ${reason}`);
}

/** Validate the subset of JSON Schema used by the checked-in config contract. */
function normalize(value: unknown, rule: ConfigSchema, field: string): unknown {
    if (rule.type === 'object') {
        if (typeof value !== 'object' || value === null || Array.isArray(value)
            || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
            invalid(field, 'expected an object');
        }
        const output: Record<string, unknown> = {};
        const input = value as Record<string, unknown>;
        for (const [key, raw] of Object.entries(input)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
                invalid(`${field}.${key}`, 'reserved property name');
            }
            const propertyRule = rule.properties?.[key];
            const name = propertyRule === undefined ? key : canonicalKey(key);
            if (Object.prototype.hasOwnProperty.call(output, name)) {
                invalid(`${field}.${key}`, 'duplicate camelCase and kebab-case aliases');
            }
            if (propertyRule !== undefined) {
                output[name] = normalize(raw, propertyRule, `${field}.${key}`);
            } else if (typeof rule.additionalProperties === 'object') {
                // User-defined label names are values, not configuration fields.
                output[name] = normalize(raw, rule.additionalProperties, `${field}.${key}`);
            } else {
                invalid(`${field}.${key}`, 'unknown field');
            }
        }
        for (const required of rule.required ?? []) {
            if (!Object.prototype.hasOwnProperty.call(output, canonicalKey(required))) {
                invalid(`${field}.${required}`, 'required field is missing');
            }
        }
        for (const [key, property] of Object.entries(rule.properties ?? {})) {
            const name = canonicalKey(key);
            if (!Object.prototype.hasOwnProperty.call(output, name) && property.default !== undefined) {
                output[name] = structuredClone(property.default);
            }
        }
        return output;
    }
    if (rule.type === 'array') {
        if (!Array.isArray(value)) {
            invalid(field, 'expected an array');
        }
        return value.map((item: unknown, index: number) => normalize(item, rule.items!, `${field}[${index}]`));
    }
    if (rule.type === 'integer') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
            invalid(field, 'expected a safe integer');
        }
        if (rule.minimum !== undefined && value < rule.minimum) {
            invalid(field, `must be at least ${rule.minimum}`);
        }
    } else if (typeof value !== rule.type) {
        invalid(field, `expected ${rule.type}`);
    }
    if (rule.enum !== undefined && !rule.enum.includes(value)) {
        invalid(field, `expected one of ${rule.enum.join(', ')}`);
    }
    if (typeof value === 'string' && rule.minLength !== undefined && value.trim().length < rule.minLength) {
        invalid(field, 'must not be empty');
    }
    return value;
}

/** All file formats share one contract and receive independent default values. */
export function normalizeConfig(input: unknown): ReleaseConfig {
    const overrides = normalize(input ?? {}, schema as ConfigSchema, 'config') as Partial<ReleaseConfig> & {$schema?: string};
    delete overrides.$schema;
    const config = deepMerge(structuredClone(defaultConfig), overrides);
    if (config.releaseAs !== '' && semver.valid(config.releaseAs) === null) {
        invalid('config.release-as', 'expected a valid SemVer');
    }
    if (config.prereleaseType !== '' && semver.valid(`1.0.0-${config.prereleaseType}.0`) === null) {
        invalid('config.prerelease-type', 'expected valid SemVer prerelease identifiers');
    }
    for (const match of config.pullRequest.titlePattern.matchAll(/\$\{([^}]+)\}/g)) {
        if (!['scope', 'component', 'version', 'branch', 'branch?'].includes(match[1])) {
            invalid('config.pull-request.title-pattern', `unknown placeholder ${match[1]}`);
        }
    }
    return config;
}
