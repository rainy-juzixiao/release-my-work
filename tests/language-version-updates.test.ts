import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readMavenVersion, updateMavenVersion} from '#@/project/maven-version.js';
import {readRustVersion, updateRustVersion} from '#@/project/rust-version.js';
import {mavenAdapter} from '#@/project/maven.js';
import {rustAdapter} from '#@/project/rust.js';

describe('Maven version selection', () => {
    it('changes the project version while preserving parent and dependency versions', () => {
        const pom = '<project><parent><groupId>parent</groupId><artifactId>base</artifactId><version>8.0.0</version></parent>'
            + '<groupId>app</groupId><artifactId>app</artifactId><version>1.0.0</version>'
            + '<dependencies><dependency><artifactId>dep</artifactId><version>7.0.0</version></dependency></dependencies></project>';
        expect(readMavenVersion(pom)).toBe('1.0.0');
        const updated = updateMavenVersion(pom, '2.0.0');
        expect(readMavenVersion(updated)).toBe('2.0.0');
        expect(updated).toContain('<artifactId>base</artifactId><version>8.0.0</version>');
        expect(updated).toContain('<artifactId>dep</artifactId><version>7.0.0</version>');
        expect(updateMavenVersion(updated, '2.0.0')).toBe(updated);
    });

    it('updates the parent only when the project inherits its version', () => {
        const pom = '<project><parent><groupId>parent</groupId><artifactId>base</artifactId><version>1.0.0</version></parent><artifactId>app</artifactId></project>';
        expect(readMavenVersion(updateMavenVersion(pom, '2.0.0'))).toBe('2.0.0');
    });

    it('resolves local version properties without overwriting expressions', () => {
        const pom = '<project><version>${revision}</version><properties><revision>${baseVersion}</revision>'
            + '<baseVersion>1.0.0</baseVersion><dependencyVersion>9.0.0</dependencyVersion></properties></project>';
        const updated = updateMavenVersion(pom, '2.0.0-SNAPSHOT');
        expect(updated).toContain('<version>${revision}</version>');
        expect(updated).toContain('<revision>${baseVersion}</revision>');
        expect(updated).toContain('<baseVersion>2.0.0-SNAPSHOT</baseVersion>');
        expect(updated).toContain('<dependencyVersion>9.0.0</dependencyVersion>');
        expect(readMavenVersion(updated)).toBe('2.0.0-SNAPSHOT');
    });

    it('respects XML namespaces and ignores comments and unrelated namespace elements', () => {
        const pom = '<?xml version="1.0"?>\r\n<p:project xmlns:p="http://maven.apache.org/POM/4.0.0" xmlns:x="urn:other">\r\n'
            + '<!-- <p:version>0.0.0</p:version> -->\r\n<x:version>9.0.0</x:version>\r\n<p:version><![CDATA[1.0.0]]></p:version>\r\n</p:project>';
        const updated = updateMavenVersion(pom, '2.0.0');
        expect(readMavenVersion(updated)).toBe('2.0.0');
        expect(updated).toContain('<x:version>9.0.0</x:version>');
        expect(updated).toContain('<!-- <p:version>0.0.0</p:version> -->');
        expect(updated).toContain('<![CDATA[2.0.0]]>');
        expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
    });

    it.each([
        '<project><version>1.0.0</project>',
        '<project><version>1.0.0</version><version>2.0.0</version></project>',
        '<project><dependencies><dependency><version>1.0.0</version></dependency></dependencies></project>',
        '<project><version>${missing}</version></project>',
        '<project><version>${a}</version><properties><a>${b}</a><b>${a}</b></properties></project>',
        '<project><version>${revision}${changelist}</version><properties><revision>1.0.0</revision></properties></project>',
    ])('refuses ambiguous or unsupported versions instead of changing another field: %s', pom => {
        expect(() => updateMavenVersion(pom, '2.0.0')).toThrow();
    });
});

describe('Cargo version updates', () => {
    it.each([
        '# leading comment\n[package]\nname = "fixture"\nversion = "1.0.0" # keep me\n',
        '[profile.release]\nlto = true\n\n[package] # package settings\nname = "fixture"\nversion = \'1.0.0\'\n',
        '# Windows\r\n[package]\r\nname = "fixture"\r\nversion = "1.0.0"\r\n',
        '["package"]\nname = "fixture"\n"version" = "1.0.0"\n',
    ])('locates the package version after comments and unrelated tables', raw => {
        const updated = updateRustVersion(raw, '2.0.0-rc.1');
        expect(readRustVersion(updated)).toBe('2.0.0-rc.1');
        expect(updated).toBe(raw.replace('1.0.0', '2.0.0-rc.1'));
        expect(updateRustVersion(updated, '2.0.0-rc.1')).toBe(updated);
    });

    it('does not mistake multiline string contents or dependencies for package versions', () => {
        const raw = '[package]\nname="fixture"\ndescription = \'\'\'\n[package]\nversion = "9.9.9"\n\'\'\'\n'
            + 'version = "1.0.0"\n[dependencies]\nexample={version="8.0.0"}\n';
        const updated = updateRustVersion(raw, '2.0.0');
        expect(updated).toContain('version = "9.9.9"');
        expect(updated).toContain('example={version="8.0.0"}');
        expect(readRustVersion(updated)).toBe('2.0.0');
    });

    it.each([
        '[workspace.package]\nversion="1.0.0"\n[package]\nname="fixture"\nversion.workspace=true\n',
        '[workspace]\nmembers=[]\n[workspace.package]\nversion="1.0.0"\n',
    ])('updates locally inherited workspace package versions', raw => {
        const updated = updateRustVersion(raw, '2.0.0');
        expect(readRustVersion(updated)).toBe('2.0.0');
        expect(updated).toBe(raw.replace('1.0.0', '2.0.0'));
    });

    it.each([
        '[package]\nname="fixture"\nversion.workspace=true\n',
        '[dependencies]\nversion="1.0.0"\n',
        '[package]\nversion = "1.0.0"\nversion = "1.1.0"\n',
        'package.name="fixture"\npackage.version="1.0.0"\n',
    ])('reports unsupported or invalid layouts instead of silently skipping', raw => {
        expect(() => updateRustVersion(raw, '2.0.0')).toThrow();
    });
});

describe('adapter file writes', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-language-')); });
    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));
    it.each([
        [mavenAdapter, 'pom.xml', '<project><version>${missing}</version></project>'],
        [rustAdapter, 'Cargo.toml', '[package]\nversion.workspace=true\n'],
    ] as const)('does not modify an invalid version source for %s', async (adapter, file, raw) => {
        fs.writeFileSync(path.join(dir, file), raw);
        await expect(adapter.writeVersion(dir, '2.0.0')).rejects.toThrow();
        expect(fs.readFileSync(path.join(dir, file), 'utf8')).toBe(raw);
    });
    it.each([mavenAdapter, rustAdapter])('reports missing files when writing with %s', async adapter => {
        await expect(adapter.writeVersion(dir, '2.0.0')).rejects.toThrow();
    });
});
