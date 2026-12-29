import { ApiError, fitsKeepaliveJson, isDiskFullApiError } from "./api.ts";
import { type Clash, mergeTexts } from "./mergeTexts.ts";

/** Someone who stops typing for this long has finished a thought. */
const PAUSE_MS = 700;
const RETRY_MS = 5_000;
/** Every try needs the latest version, and someone else can be a little faster each time. */
const MOST_TRIES = 5;

const CHOOSE_FIRST = "Someone else has changed the same lines. Choose which ones to keep first.";

/** A title and its text, as the server has them. What doesn't exist yet has version 0. */
export interface SavedText {
  title: string;
  contentMd: string;
  version: number;
}

export interface SaveOptions {
  /** A page keeps one version for all that is written in a few minutes, rather than one for each save */
  autosave?: boolean;
  batchId?: string;
}

/** Where a text comes from, and where it goes. */
export interface TextStore {
  load: () => Promise<SavedText>;
  /** Fails with the status 409 when someone has changed it since the expected version */
  saveText: (
    contentMd: string,
    options: SaveOptions & { expectedVersion: number },
  ) => Promise<SavedText>;
  saveTitle?: (title: string, options: SaveOptions) => Promise<SavedText>;
  /** Titles longer than this are kept in the field with an inline warning and not sent to the server. */
  maxTitleLength?: number;
}

export interface DraftState {
  title: string;
  contentMd: string;
  /** Text is "waiting" until someone stops typing, and "stuck" when it can't be saved right now. */
  status: "saved" | "waiting" | "saving" | "stuck";
  /** Why the last save has failed */
  error: unknown;
  /** Lines that someone else has changed too. Until the user has chosen, nothing is saved. */
  clashes: readonly Clash[];
  /** Whether the user is choosing right now */
  isChoosing: boolean;
}

/**
 * What someone is writing in this window: a page, or the title and the notes of an item. It saves by
 * itself, one change after the other, and brings in what others change meanwhile. It works without a
 * screen, so that text isn't lost when someone leaves.
 */
export class TextDraft {
  readonly #store: TextStore;
  readonly #listeners = new Set<() => void>();
  #state: DraftState;
  #saved: SavedText;
  /** The text of the last save. If the answer got lost, the server has it anyway. */
  #sent: string | null = null;
  /** What someone has saved who changed the same lines */
  #theirs: SavedText | null = null;
  #isSaving = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #queue: Promise<void> = Promise.resolve();

  constructor(saved: SavedText, store: TextStore) {
    this.#store = store;
    this.#saved = saved;
    const { title, contentMd } = saved;
    const nothing = { status: "saved", error: null, clashes: [], isChoosing: false } as const;
    this.#state = { title, contentMd, ...nothing };
  }

  getState = (): DraftState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  get isSaved(): boolean {
    return this.#isTextSaved && this.#newTitle === null;
  }

  /**
   * Whether the window can close without losing anything: all is saved, or a single keepalive-safe
   * text request away from it, which the browser still finishes. Unsaved title renames always guard
   * against closing because a page rename may run a 2-step backlinks check first.
   */
  get canClose(): boolean {
    const { contentMd, error } = this.#state;
    if (this.#isSaving || error || this.#theirs || this.#newTitle !== null) return false;
    return (
      this.#isTextSaved ||
      fitsKeepaliveJson({
        dateKey: "0000-00-00",
        spaceId: null,
        description: contentMd,
        autosave: true,
        expectedVersion: this.#saved.version,
      })
    );
  }

  writeText = (contentMd: string): void => {
    if (contentMd === this.#state.contentMd) return;
    this.#set({ contentMd, error: null });
    // Maybe the lines that both have changed are the same by now
    if (this.#theirs) this.#take(this.#theirs);
    this.#saveSoon();
  };

  /** A title doesn't save by itself while someone types it, because half of one is of no use. */
  writeTitle = (title: string): void => this.#set({ title });

  /** Someone is done with the title. There always is one, so without a new one the old one is back. */
  finishTitle = (): Promise<void> => {
    if (this.#state.title.trim() === "") this.#set({ title: this.#saved.title });
    return this.save();
  };

  /** Saves what isn't saved yet. Fails if that doesn't work, or if the user has to choose first. */
  save = (options: SaveOptions = {}): Promise<void> =>
    this.#run(
      () => this.isSaved,
      async () => {
        await this.#saveText(options);
        await this.#saveTitle(options);
      },
    );

  /** Brings in what the server has now. */
  receive = (now: SavedText): void => {
    const { version } = this.#saved;
    const isGone = now.version === 0 && version > 0;
    // After the save that is on its way, because its answer can be newer than this
    void this.#queue.then(() => {
      if (isGone) {
        // What someone is writing stays, and starts it again
        if (this.isSaved && this.#saved.version === version) this.#accept(now, now.contentMd);
        return;
      }
      const wasNotFound = this.#state.error instanceof ApiError && this.#state.error.status === 404;
      if (now.version <= (this.#theirs ?? this.#saved).version) {
        if (wasNotFound && !this.isSaved && !this.#theirs) {
          void this.save({ autosave: true }).catch(() => {});
        }
        return;
      }
      this.#take(now);
      if (wasNotFound && !this.isSaved && !this.#theirs) {
        // Came back from the trash: save kept notes and title right away.
        void this.save({ autosave: true }).catch(() => {});
      } else {
        this.#saveSoon();
      }
    });
  };

  /** There is nothing left to save, because someone has deleted all of it. */
  discard = (): void => {
    clearTimeout(this.#timer);
    const { title, contentMd } = this.#state;
    this.#saved = { ...this.#saved, title, contentMd };
    this.#sent = null;
    this.#theirs = null;
    this.#set({ error: null, clashes: [], isChoosing: false });
  };

  askToChoose = (isChoosing: boolean): void =>
    this.#set({ isChoosing: isChoosing && this.#theirs !== null });

  /** Keeps one version of the lines that both have changed. The other one stays in the history. */
  choose = (winner: "mine" | "theirs"): Promise<void> => {
    clearTimeout(this.#timer);
    const run = this.#queue.then(async () => {
      const theirs = this.#theirs;
      if (!theirs) return;
      const { contentMd } = this.#state;
      const { contentMd: base } = this.#saved;
      const merge = (side: typeof winner) =>
        mergeTexts(base, contentMd, theirs.contentMd, side).text;
      const mineMerged = merge("mine");
      const chosen = merge(winner);

      this.#isSaving = true;
      this.#set({ error: null });
      try {
        // Save the user's merged version first so it stays in server history before switching to
        // `theirs`. Preserve `this.#theirs` and clashes until this succeeds so a failed save never
        // destroys the user's conflicting edits.
        let savedMine: SavedText;
        try {
          savedMine = await this.#store.saveText(mineMerged, {
            expectedVersion: theirs.version,
          });
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            this.#take(await this.#store.load());
            if (this.#theirs) throw new Error(CHOOSE_FIRST);
            await this.#saveText({});
            await this.#saveTitle({});
            this.#isSaving = false;
            this.#set();
            return;
          }
          throw error;
        }
        this.#accept(savedMine, chosen);
        if (chosen !== savedMine.contentMd) {
          await this.#saveText({});
        }
        await this.#saveTitle({});
        this.#isSaving = false;
        this.#set();
      } catch (error) {
        this.#isSaving = false;
        this.#set(this.#theirs ? {} : { error });
        if (!this.#theirs && (!(error instanceof ApiError) || isDiskFullApiError(error))) {
          clearTimeout(this.#timer);
          this.#timer = setTimeout(() => this.save({ autosave: true }).catch(() => {}), RETRY_MS);
        }
        throw error;
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  };

  get #isTextSaved(): boolean {
    return this.#state.contentMd === this.#saved.contentMd;
  }

  /** The title that isn't saved yet, unless it exceeds the field's limit */
  get #newTitle(): string | null {
    if (!this.#store.saveTitle) return null;
    const title = this.#state.title.trim();
    if (!title || title === this.#saved.title) return null;
    if (this.#store.maxTitleLength !== undefined && title.length > this.#store.maxTitleLength) {
      return null;
    }
    return title;
  }

  #set(change: Partial<Omit<DraftState, "status">> = {}): void {
    const next = { ...this.#state, ...change };
    const isTextSaved = next.contentMd === this.#saved.contentMd;
    if (this.#isSaving) next.status = "saving";
    else if (next.error || next.clashes.length > 0) next.status = "stuck";
    else next.status = isTextSaved ? "saved" : "waiting";
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }

  #saveSoon(): void {
    clearTimeout(this.#timer);
    if (this.#theirs || this.#isTextSaved) return;
    this.#timer = setTimeout(() => {
      this.#run(
        () => this.#isTextSaved,
        () => this.#saveText({ autosave: true }),
      ).catch(() => {}); // The status says so
    }, PAUSE_MS);
  }

  /** One save after the other, because each needs the version that the one before it has made. */
  #run(isDone: () => boolean, save: () => Promise<void>): Promise<void> {
    clearTimeout(this.#timer);
    const run = this.#queue.then(async () => {
      if (isDone()) return;
      if (this.#theirs) throw new Error(CHOOSE_FIRST);
      this.#isSaving = true;
      this.#set({ error: null });
      try {
        await save();
        this.#isSaving = false;
        this.#set();
      } catch (error) {
        this.#isSaving = false;
        this.#set(this.#theirs ? {} : { error });
        // Without an answer from the server, or while the disk is full, the same save can work
        // once the connection returns or disk space is freed.
        if (!this.#theirs && (!(error instanceof ApiError) || isDiskFullApiError(error))) {
          clearTimeout(this.#timer);
          this.#timer = setTimeout(() => this.save({ autosave: true }).catch(() => {}), RETRY_MS);
        }
        throw error;
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async #saveText(options: SaveOptions): Promise<void> {
    for (let tries = 1; !this.#isTextSaved; tries += 1) {
      const { contentMd } = this.#state;
      const expectedVersion = this.#saved.version;
      this.#sent = contentMd;
      try {
        const saved = await this.#store.saveText(contentMd, { ...options, expectedVersion });
        this.#sent = null;
        this.#take(saved, { contentMd });
        return;
      } catch (error) {
        if (error instanceof ApiError) this.#sent = null;
        const isOutdated = error instanceof ApiError && error.status === 409;
        if (!isOutdated || tries === MOST_TRIES) throw error;
        this.#take(await this.#store.load());
        if (this.#theirs) throw new Error(CHOOSE_FIRST);
      }
    }
  }

  async #saveTitle(options: SaveOptions): Promise<void> {
    const newTitle = this.#newTitle;
    if (newTitle === null || !this.#store.saveTitle) return;
    const { title } = this.#state;
    this.#take(await this.#store.saveTitle(newTitle, options), { title });
  }

  /** Brings together what the server has now and what this window has, which may be `sent` or more. */
  #take(now: SavedText, sent: Partial<SavedText> = {}): void {
    let base = sent.contentMd ?? this.#saved.contentMd;
    // The answer to a save got lost, or someone deleted it and it starts again
    if (now.contentMd === this.#sent || now.version === 0) base = now.contentMd;
    const { text, clashes } = mergeTexts(base, this.#state.contentMd, now.contentMd);
    if (clashes.length > 0) {
      this.#theirs = now;
      this.#set({ clashes });
    } else {
      this.#accept(now, text, sent.title);
    }
  }

  #accept(now: SavedText, contentMd: string, sentTitle = this.#saved.title): void {
    const title = this.#state.title === sentTitle ? now.title : this.#state.title;
    this.#saved = now;
    this.#sent = null;
    this.#theirs = null;
    this.#set({ title, contentMd, error: null, clashes: [], isChoosing: false });
  }
}
