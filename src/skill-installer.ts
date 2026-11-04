/**
 * Skill Installer
 *
 * Copies the bundled Moonsurf browser skill to the user's Claude skills directory.
 *
 * In the npm package the skill is read from skills/ next to dist/. In the
 * single executable (scripts/build-sea.mjs) there is no folder: the files are
 * embedded as SEA assets under the key "skills/moonsurf-browser/<file>".
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SKILL_NAME = 'moonsurf-browser';
const SKILL_FILES = ['SKILL.md', 'REFERENCE.md'];

interface SeaModule {
    isSea(): boolean;
    getAsset(key: string): ArrayBuffer;
}

/** node:sea when running as a single executable application, else null. */
function getSea(): SeaModule | null {
    try {
        const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
        const sea = getBuiltin?.('node:sea') as SeaModule | undefined;
        return sea && sea.isSea() ? sea : null;
    } catch {
        return null;
    }
}

interface SkillSource {
    description: string;
    read(file: string): Buffer | null;
}

function getSkillSource(): SkillSource | null {
    const sea = getSea();
    if (sea) {
        return {
            description: '(embedded in this executable)',
            read(file) {
                try {
                    return Buffer.from(sea.getAsset(`skills/${SKILL_NAME}/${file}`));
                } catch {
                    return null;
                }
            },
        };
    }

    // In npm package: dist/skill-installer.js -> skills/moonsurf-browser/
    const sourceDir = path.resolve(__dirname, '..', 'skills', SKILL_NAME);
    if (!fs.existsSync(sourceDir)) {
        console.error('[Skill Installer] Error: Skill files not found in package');
        console.error('[Skill Installer] Expected location:', sourceDir);
        return null;
    }
    return {
        description: sourceDir,
        read(file) {
            const sourcePath = path.join(sourceDir, file);
            return fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath) : null;
        },
    };
}

export function installSkill(): void {
    const homeDir = process.env.HOME || process.env.USERPROFILE;
    if (!homeDir) {
        console.error('[Skill Installer] Error: Could not determine home directory');
        process.exit(1);
    }

    const targetDir = path.join(homeDir, '.claude', 'skills', SKILL_NAME);

    const source = getSkillSource();
    if (!source) {
        process.exit(1);
    }

    console.error('[Skill Installer] Installing Moonsurf browser skill...');
    console.error(`[Skill Installer] Source: ${source.description}`);
    console.error(`[Skill Installer] Target: ${targetDir}`);

    // Create target directory
    try {
        fs.mkdirSync(targetDir, { recursive: true });
    } catch (error) {
        console.error('[Skill Installer] Error creating target directory:', error);
        process.exit(1);
    }

    // Copy skill files
    let copied = 0;

    for (const file of SKILL_FILES) {
        const content = source.read(file);
        const targetPath = path.join(targetDir, file);

        if (content) {
            try {
                fs.writeFileSync(targetPath, content);
                console.error(`[Skill Installer] Copied: ${file}`);
                copied++;
            } catch (error) {
                console.error(`[Skill Installer] Error copying ${file}:`, error);
            }
        } else {
            console.error(`[Skill Installer] Warning: ${file} not found in source`);
        }
    }

    if (copied > 0) {
        console.error('');
        console.error('[Skill Installer] Installation complete!');
        console.error('');
        console.error('The Moonsurf browser skill is now available in Claude Code.');
        console.error('Claude will automatically use it when you ask to automate browsers.');
        console.error('');
        console.error(`Installed to: ${targetDir}`);
    } else {
        console.error('[Skill Installer] Error: No files were copied');
        process.exit(1);
    }
}

export function uninstallSkill(): void {
    const homeDir = process.env.HOME || process.env.USERPROFILE;
    if (!homeDir) {
        console.error('[Skill Installer] Error: Could not determine home directory');
        process.exit(1);
    }

    const targetDir = path.join(homeDir, '.claude', 'skills', 'moonsurf-browser');

    if (!fs.existsSync(targetDir)) {
        console.error('[Skill Installer] Skill not installed');
        return;
    }

    try {
        fs.rmSync(targetDir, { recursive: true });
        console.error('[Skill Installer] Moonsurf browser skill uninstalled');
        console.error(`[Skill Installer] Removed: ${targetDir}`);
    } catch (error) {
        console.error('[Skill Installer] Error uninstalling skill:', error);
        process.exit(1);
    }
}

export function showSkillStatus(): void {
    const homeDir = process.env.HOME || process.env.USERPROFILE;
    if (!homeDir) {
        console.error('[Skill Installer] Error: Could not determine home directory');
        process.exit(1);
    }

    const targetDir = path.join(homeDir, '.claude', 'skills', 'moonsurf-browser');
    const skillFile = path.join(targetDir, 'SKILL.md');

    if (fs.existsSync(skillFile)) {
        console.error('[Skill Status] Moonsurf browser skill is installed');
        console.error(`[Skill Status] Location: ${targetDir}`);

        // Show file info
        const files = fs.readdirSync(targetDir);
        console.error(`[Skill Status] Files: ${files.join(', ')}`);
    } else {
        console.error('[Skill Status] Moonsurf browser skill is NOT installed');
        console.error('');
        console.error('To install, run:');
        console.error('  npx @moonsurf/browser-control --install-skill');
    }
}
