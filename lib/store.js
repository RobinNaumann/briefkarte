// Tiny JSON-file store for letters. Writes are serialized and atomic.

import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

export class Store {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'letters.json');
    this.letters = [];
    this.writing = Promise.resolve();
  }

  async load() {
    try {
      this.letters = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.letters = [];
    }
  }

  save() {
    const data = JSON.stringify(this.letters, null, 2);
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, data);
      await rename(tmp, this.file);
    });
    return this.writing;
  }

  all() {
    return this.letters;
  }

  get(id) {
    return this.letters.find((l) => l.id === id);
  }

  async add(letter) {
    this.letters.push(letter);
    await this.save();
    return letter;
  }

  async remove(id) {
    const before = this.letters.length;
    this.letters = this.letters.filter((l) => l.id !== id);
    if (this.letters.length !== before) await this.save();
    return this.letters.length !== before;
  }
}
