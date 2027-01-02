import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hashRequest, scrub } from "./hash.js";
import type { Fixture, IFixtureStore, McpResponse } from "./types.js";

function parseFixture(content: string, filePath: string): Fixture {
  const fixture = JSON.parse(content) as Partial<Fixture> | null;
  if (
    typeof fixture?.paramsHash !== "string" ||
    typeof fixture.method !== "string" ||
    typeof fixture.recordedAt !== "string" ||
    fixture.response?.jsonrpc !== "2.0" ||
    (typeof fixture.response.id !== "number" &&
      typeof fixture.response.id !== "string")
  ) {
    throw new TypeError(`Invalid fixture record: ${filePath}`);
  }
  return fixture as Fixture;
}

export class FixtureStore implements IFixtureStore {
  private readonly fixtures = new Map<string, Fixture>();
  private readonly scrubFields: string[];

  constructor(scrubFields: string[] = []) {
    this.scrubFields = [...scrubFields];
  }

  private key(method: string, params?: Record<string, unknown>): string {
    return hashRequest(method, params, this.scrubFields);
  }

  get(method: string, params?: Record<string, unknown>): Fixture | undefined {
    const fixture = this.fixtures.get(this.key(method, params));
    return fixture ? structuredClone(fixture) : undefined;
  }

  set(
    method: string,
    params: Record<string, unknown> | undefined,
    response: McpResponse
  ): void {
    const paramsHash = this.key(method, params);
    let storedParams = params;
    if (storedParams && this.scrubFields.length > 0) {
      storedParams = scrub(storedParams, this.scrubFields) as Record<
        string,
        unknown
      >;
    }
    const fixture: Fixture = {
      method,
      params: storedParams,
      paramsHash,
      recordedAt: new Date().toISOString(),
      response,
    };
    this.fixtures.set(paramsHash, structuredClone(fixture));
  }

  async save(dirPath: string): Promise<void> {
    await Promise.all(
      Array.from(this.fixtures.values(), async (fixture) => {
        const methodDir = join(dirPath, fixture.method.replace(/\//g, "_"));
        await mkdir(methodDir, { recursive: true });
        const filePath = join(methodDir, `${fixture.paramsHash}.json`);
        await writeFile(filePath, JSON.stringify(fixture, null, 2), "utf-8");
      })
    );
  }

  async load(dirPath: string): Promise<void> {
    let methodDirs: string[];
    try {
      methodDirs = await readdir(dirPath);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return; // directory doesn't exist yet, nothing to load
      }
      throw error;
    }

    const fixtureGroups = await Promise.all(
      methodDirs.map(async (methodDir): Promise<Fixture[]> => {
        const fullMethodDir = join(dirPath, methodDir);
        let entries: Dirent[];
        try {
          entries = await readdir(fullMethodDir, { withFileTypes: true });
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOTDIR"
          ) {
            return []; // Ignore ordinary files in the fixture root.
          }
          throw error;
        }
        return Promise.all(
          entries
            .filter(
              (entry) => !entry.isDirectory() && entry.name.endsWith(".json")
            )
            .map(async (entry): Promise<Fixture> => {
              const filePath = join(fullMethodDir, entry.name);
              const content = await readFile(filePath, "utf-8");
              return parseFixture(content, filePath);
            })
        );
      })
    );
    const imported = new Map<string, Fixture>();
    for (const fixture of fixtureGroups.flat()) {
      if (imported.has(fixture.paramsHash)) {
        throw new TypeError(`Duplicate fixture key: ${fixture.paramsHash}`);
      }
      imported.set(fixture.paramsHash, fixture);
    }
    for (const [key, fixture] of imported) {
      this.fixtures.set(key, fixture);
    }
  }

  clear(): void {
    this.fixtures.clear();
  }
}
