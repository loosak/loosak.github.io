<script lang="ts">
  import { tick } from 'svelte';
  import { FitAddon, init, Terminal } from 'ghostty-web';
  import { LineEditor } from './lineEditor';
  import type { PythonEvent, RunResult } from './python-runtime';
  import { python } from './python';

  // The interpreter is not owned by this component (see lib/python.ts): it is a terminal *view* of the
  // shared one, so it can be mounted, hidden or replaced without losing the namespace.
  let {
    showCanvas = true,
    canvasHidden = $bindable(false),
    terminalHidden = $bindable(false),
    autofocus = true,
  }: {
    showCanvas?: boolean;
    canvasHidden?: boolean;
    terminalHidden?: boolean;
    /** Focus the terminal when it is created. Turn off when it sits in a window the user may not be looking at. */
    autofocus?: boolean;
  } = $props();

  let host = $state<HTMLDivElement>();
  let canvasHost = $state<HTMLDivElement>();

  let controls: { clear(): void; focus(): void } | undefined;

  /** Put the cursor in the terminal (it must be visible: a display:none terminal cannot take focus). */
  export function focus() {
    controls?.focus();
  }

  /** Clear the screen and scrollback; the prompt stays. */
  export function clear() {
    controls?.clear();
  }

  /** Throw the interpreter away and start a new one (fresh namespace, fresh canvas). Same as `python.reset()`. */
  export function reset() {
    python.reset().catch(() => {}); // a failed boot is reported by the fatal event
    controls?.focus();
  }

  // Focus the terminal once the DOM has caught up, so typing continues where the button click left off.
  // (A terminal that is still display:none cannot take focus.)
  const refocus = () => tick().then(() => !terminalHidden && controls?.focus());

  /**
   * Hide or show the canvas panel; the terminal takes the full width while it is hidden.
   * The <canvas> stays in the DOM (the worker owns it), so a running pygame loop keeps drawing, unseen.
   * Ignored when it would leave nothing on screen.
   */
  export function toggleCanvas() {
    if (!canvasHidden && terminalHidden) return;
    canvasHidden = !canvasHidden;
    refocus();
  }

  /**
   * Hide or show the terminal; the canvas is centred while it is hidden. The interpreter keeps running
   * and output still collects in the scrollback. Ignored when it would leave nothing on screen.
   */
  export function toggleTerminal() {
    if (!terminalHidden && (canvasHidden || !showCanvas)) return;
    terminalHidden = !terminalHidden;
    refocus();
  }

  const eol = (s: string) => s.replace(/\r?\n/g, '\r\n');
  const RED = '\x1b[31m';
  const DIM = '\x1b[2m';

  async function boot(el: HTMLElement, signal: AbortSignal): Promise<() => void> {
    await init(); // loads the ghostty-vt WASM (embedded in the package)
    if (signal.aborted) return () => {};

    const term = new Terminal({
      fontSize: 14,
      fontFamily: 'ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace',
      cursorBlink: true,
      theme: {
        background: '#0d1117',
        foreground: '#c9d1d9',
        cursor: '#58a6ff',
        selectionBackground: '#264f78',
        red: '#ff7b72',
        green: '#7ee787',
        yellow: '#e3b341',
        magenta: '#d2a8ff',
        cyan: '#79c0ff',
        brightBlack: '#6e7681',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    fit.observeResize();
    if (autofocus) {
      term.focus();
    } else {
      // term.open() focuses the terminal by itself, and again from a setTimeout(0). Where it should not take
      // the cursor, take it back now and once more after that timer (timers run in order, ours is last).
      const unfocus = () => {
        if (el.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
      };
      unfocus();
      setTimeout(unfocus, 0);
    }

    let disposed = false;

    // Tracks whether the cursor is at column 0, so the prompt never lands on
    // top of output like print('x', end='').
    let atLineStart = true;
    const emit = (text: string, sgr = '') => {
      if (!text) return;
      term.write(sgr ? sgr + text + '\x1b[0m' : text);
      atLineStart = text.endsWith('\n');
    };

    // Code run from elsewhere (python.exec, e.g. a code editor) writes to this terminal too. While it
    // runs, the prompt steps aside and comes back afterwards with whatever was typed so far.
    let execActive = false;
    let pendingPrompt: string | undefined; // a prompt that became due while the exec was running

    const editor = new LineEditor(
      {
        write: (data) => term.write(data),
        submit: (line) => void run(line),
        interrupt: () => void python.discardInput().catch(() => {}),
        complete: (source) => python.complete(source),
      },
      () => term.cols,
    );

    const showPrompt = (ps: string) => {
      if (execActive) pendingPrompt = ps;
      else editor.prompt(ps);
    };

    function showResult(res: RunResult) {
      if (res.status === 'error') emit(eol(res.text.trimEnd()) + '\r\n', RED);
      else if (res.status === 'result') emit(eol(res.text) + '\r\n');
      if (!atLineStart) emit('\r\n');
    }

    async function run(line: string) {
      try {
        const res = await python.run(line);
        if (disposed) return;
        showResult(res);
        showPrompt(res.status === 'incomplete' ? '... ' : '>>> ');
      } catch {
        // The interpreter was reset or died: the restart / fatal event has already updated the screen.
      }
    }

    function showBanner(banner: string) {
      term.write('\x1b[2K\r' + eol(banner) + '\r\n');
      atLineStart = true;
      editor.prompt('>>> ');
    }

    function showLoading() {
      execActive = false;
      pendingPrompt = undefined;
      editor.lock();
      term.write('\x1b[H\x1b[2J\x1b[3JLoading Pyodide…');
      atLineStart = true;
    }

    function showCrash(message: string) {
      execActive = false;
      pendingPrompt = undefined;
      if (editor.suspend()) atLineStart = true; // take the prompt away, nothing will answer it
      editor.lock();
      if (!atLineStart) emit('\r\n');
      emit(eol(message.trimEnd()) + '\r\n', RED);
      emit('The interpreter stopped. Use reset to start a new one.\r\n', DIM);
    }

    const onEvent = (e: PythonEvent) => {
      switch (e.type) {
        case 'stdout':
          emit(eol(e.data));
          break;
        case 'stderr':
          emit(eol(e.data), RED);
          break;
        case 'info': // package download progress
          emit(eol(e.data) + '\r\n', DIM);
          break;
        case 'ready':
          showBanner(e.banner);
          break;
        case 'restart':
          showLoading();
          break;
        case 'fatal':
          showCrash(e.message);
          break;
        case 'exec-start':
          execActive = true;
          if (editor.suspend()) atLineStart = true;
          break;
        case 'exec-end': {
          execActive = false;
          if (!atLineStart && e.result.status === 'error') emit('\r\n');
          showResult(e.result);
          const ps = pendingPrompt;
          pendingPrompt = undefined;
          if (ps !== undefined) editor.prompt(ps);
          else editor.resume();
          break;
        }
      }
    };

    controls = {
      focus: () => term.focus(),
      clear() {
        editor.clear();
        term.focus();
      },
    };

    term.onData((data) => editor.feed(data));

    // Subscribe first, then look at where the shared interpreter stands: it may already be running
    // (this terminal was mounted later, or replaced), with a namespace worth keeping.
    const unsubscribe = python.subscribe(onEvent);
    if (python.error !== undefined) showCrash(python.error);
    else if (python.banner !== undefined) showBanner(python.banner);
    else term.write('Loading Pyodide…');
    python.start().catch(() => {}); // boots it if nobody has; a failure arrives as the fatal event

    return () => {
      disposed = true;
      controls = undefined;
      unsubscribe();
      term.dispose();
    };
  }

  $effect(() => {
    if (!host) return;
    const ctl = new AbortController();
    let dispose: (() => void) | undefined;
    boot(host, ctl.signal)
      .then((d) => (ctl.signal.aborted ? d() : (dispose = d)))
      .catch(console.error);
    return () => {
      ctl.abort();
      dispose?.();
    };
  });

  // The canvas element belongs to the interpreter (it is a new one after every reset); this only shows it.
  $effect(() => {
    if (!canvasHost) return;
    if (python.canvas) canvasHost.replaceChildren(python.canvas);
    else canvasHost.replaceChildren();
  });
</script>

<div
  class="pyterminal"
  class:with-canvas={showCanvas && !canvasHidden && !terminalHidden}
  class:canvas-only={terminalHidden}
>
  <div class="term" class:off={terminalHidden} bind:this={host}></div>
  {#if showCanvas}
    <div class="screen" class:off={canvasHidden} bind:this={canvasHost}></div>
  {/if}
</div>

<style>
  .pyterminal {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    height: 100%;
    padding: 12px;
    box-sizing: border-box;
  }
  .pyterminal.with-canvas {
    grid-template-columns: minmax(0, 1fr) minmax(0, 640px);
  }
  .term {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border-radius: 8px;
    background: #0d1117;
  }
  .screen {
    min-width: 0;
    min-height: 0;
    align-self: start;
  }
  /* the <canvas> is created by the python runtime, so it is outside this component's scoped styles */
  .screen :global(canvas) {
    display: block;
    width: 100%;
    height: auto; /* keeps the aspect ratio of whatever size pygame sets */
    border-radius: 8px;
    background: #000;
    image-rendering: pixelated;
  }
  .off {
    display: none;
  }
  /* terminal hidden: one centred canvas that fits the pane both ways (object-fit keeps its aspect ratio) */
  .canvas-only {
    grid-template-rows: minmax(0, 1fr);
  }
  .canvas-only .screen {
    justify-self: center;
    align-self: stretch;
    width: 100%;
    max-width: 960px;
  }
  .canvas-only .screen :global(canvas) {
    height: 100%;
    object-fit: contain;
  }
  @media (max-width: 900px) {
    .pyterminal.with-canvas {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: minmax(0, 1fr) auto;
    }
  }
</style>
