import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

// Installed files, Skill copies and the registry live on the same filesystem.
// Retain every previous directory until the synchronous repository write commits.
export class LibraryFileStage {
  readonly root: string;
  readonly #changes: { destination: string; staged?: string | undefined }[] = [];
  readonly #restore: (() => void)[] = [];
  #preserve = false;
  constructor(parent: string) {
    mkdirSync(parent, { recursive: true });
    this.root = mkdtempSync(join(parent, ".library-stage-"));
  }
  replace(destination: string, staged?: string) {
    if (this.#changes.some((change) => change.destination === destination))
      throw new Error("Duplicate Library destination");
    this.#changes.push({ destination, staged });
  }
  publish() {
    for (const [i, { destination, staged }] of this.#changes.entries()) {
      mkdirSync(dirname(destination), { recursive: true });
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error("A managed path was replaced by a link");
      if (existsSync(destination)) {
        const previous = join(this.root, `previous-${i}`);
        renameSync(destination, previous);
        this.#restore.push(() => renameSync(previous, destination));
      }
      if (staged) {
        renameSync(staged, destination);
        this.#restore.push(() => renameSync(destination, staged));
      }
    }
  }
  rollback() {
    const errors: unknown[] = [];
    for (const restore of this.#restore.reverse()) {
      try {
        restore();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      this.#preserve = true;
      throw new AggregateError(errors, `Library rollback needs attention. Previous files retained in ${this.root}`);
    }
  }
  close() {
    if (!this.#preserve) rmSync(this.root, { recursive: true, force: true });
  }
}
