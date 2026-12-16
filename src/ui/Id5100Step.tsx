// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The flash step of the Icom ID-5100: the command line's `id5100` on the page. The main
 * unit and the head are written one at a time through Icom's loader over Web Serial,
 * with Icom's RAM flashers and boot block taken from Icom's updater, which the person
 * gives the page. The first install backs up the main unit's EEPROM as soon as OpenRTX
 * runs there, and only then lets OpenRTX use it.
 *
 * Browsers cannot download Icom's updater for a page (Icom's server does not allow it),
 * so the page sends the person to Icom's download page, where Icom's terms are, and takes
 * the zip back. It is checked as the command line checks it.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { makeBundle } from '../backup/bundle.ts';
import type { BackupRecord, BackupStore } from '../backup/store.ts';
import { sha256Hex } from '../bytes.ts';
import { isChooserCancel, type DeviceEnv } from '../devices.ts';
import { id5100Ports, type Id5100Ports } from '../drivers/id5100-serial.ts';
import { fileBytes, saveFile, type Build, type BuildFile } from '../firmware/builds.ts';
import {
  headImage,
  headPlan,
  headProblems,
  headVersionSent,
  mainImage,
  mainPlan,
  mainProblems,
  mainVersion,
  sum16,
  type HeadEntry,
  type HeadRoute,
  type Id5100Stock,
} from '../flash/id5100.ts';
import {
  eepromBackup,
  eepromOf,
  ID5100,
  id5100Files,
  runId5100,
  writesHead,
  writesMain,
  type Id5100Action,
  type Id5100Outcome,
  type MainEntry,
} from '../flash/id5100-flow.ts';
import { ICOM_UPDATER, stockFromUpdater } from '../flash/id5100-updater.ts';
import { englishOf, messageOf, type Progress } from '../flash/types.ts';
import { msg, msgc, rich, t, tc } from '../i18n/index.ts';
import type { Radio } from '../radios.ts';
import { lastFlashed } from '../settings.ts';
import { Activity, paintGate } from './Activity.tsx';
import { BuildFacts } from './BuildFacts.tsx';
import { ChooserHelp, ChooserHint } from './Chooser.tsx';
import { DropZone, formatSize, Notice, Out } from './common.tsx';
import { ExperimentalGate } from './Experimental.tsx';
import { Download } from './FlashStep.tsx';
import { RadioArt } from './RadioArt.tsx';
import { StillFailing, type ReportDraft } from './Report.tsx';

interface Props {
  radio: Radio;
  build: Build;
  env: DeviceEnv;
  /** Whether this browser has Web Serial. */
  supported: boolean;
  /** Whether writing is allowed: the radio was checked on hardware, or experimental flashing is on. */
  allowed: boolean;
  /** Turns experimental flashing on or off. */
  onExperimental: (on: boolean) => void;
  /** Tells the page the radio is being read or written, so nothing else starts. */
  onBusy: (busy: boolean) => void;
  store: BackupStore;
  /** Every backup this browser holds, of any model. */
  records: BackupRecord[];
  /** A backup was kept in the browser. */
  onStored: () => void;
}

/** Icom's images and RAM flashers, and where they came from. */
interface Updater {
  stock: Id5100Stock;
  /** The file the person gave; null for the simulator's stand-ins. */
  file: string | null;
}

/** An EEPROM image to write back or to set up from, and what it is called. */
interface Eeprom {
  name: string;
  data: Uint8Array;
}

/** A backup of the EEPROM made on this visit. */
interface Saved {
  name: string;
  zip: Uint8Array;
  kept: boolean;
}

/** What the page waits for the person to say in the middle of an action. */
type Prompt =
  | { kind: 'break'; answer: (go: boolean) => void }
  | { kind: 'eeinit'; name: string; answer: (now: boolean) => void };

/** Where an action stands. */
type Status = 'idle' | 'running' | 'done' | 'error';

/** The actions in the order the list shows them, each with its words. English; shown through `t()`. */
const ACTIONS: { id: Id5100Action; label: string; note: string }[] = [
  {
    id: 'install',
    label: msgc('what the ID-5100 step does', 'First install on the main unit'),
    note: msg('Flashes the main unit, then backs up its EEPROM and lets OpenRTX use it.'),
  },
  {
    id: 'flash-main',
    label: msgc('what the ID-5100 step does', 'Main unit'),
    note: msg('Flashes the main unit only.'),
  },
  {
    id: 'flash-head',
    label: msgc('what the ID-5100 step does', 'Head'),
    note: msg('Flashes the controller head.'),
  },
  {
    id: 'versions',
    label: msgc('what the ID-5100 step does', 'Read the firmware versions'),
    note: msg('Asks Icom’s update service on the main unit; writes nothing.'),
  },
  {
    id: 'backup',
    label: msgc('what the ID-5100 step does', 'Back up the EEPROM'),
    note: msg('Reads it through OpenRTX on the main unit, twice, and saves it.'),
  },
  {
    id: 'restore-backup',
    label: msgc('what the ID-5100 step does', 'Write an EEPROM backup back'),
    note: msg('Never writes Icom’s calibration page.'),
  },
  {
    id: 'eeinit',
    label: msgc('what the ID-5100 step does', 'Set up the EEPROM for OpenRTX'),
    note: msg('Lets OpenRTX use it, once it matches a backup.'),
  },
  {
    id: 'stock-main',
    label: msgc('what the ID-5100 step does', 'Icom’s firmware back on the main unit'),
    note: msg('From Icom’s updater.'),
  },
  {
    id: 'stock-head',
    label: msgc('what the ID-5100 step does', 'Icom’s firmware back on the head'),
    note: msg('From Icom’s updater.'),
  },
];

/** One group of choices, as radio buttons with a line of explanation each. */
function Choices<T extends string>(props: {
  legend: string;
  value: T;
  options: { id: T; label: string; note?: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  disabled: boolean;
  testid: string;
}) {
  return (
    <fieldset class="fieldset gap-2 p-0" data-testid={props.testid}>
      <legend class="fieldset-legend pt-0 text-base font-medium">{props.legend}</legend>
      {props.options.map((option) => (
        <label class="flex cursor-pointer items-start gap-3" key={option.id}>
          <input
            type="radio"
            class="radio radio-sm mt-0.5"
            name={props.testid}
            checked={props.value === option.id}
            disabled={props.disabled || option.disabled}
            data-testid={`${props.testid}-${option.id}`}
            onChange={() => props.onChange(option.id)}
          />
          <span class="flex flex-col">
            <span class="text-base">{option.label}</span>
            {option.note && <span class="text-sm text-muted">{option.note}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** The bytes of a build file, loaded when it changes; null until then or without one. */
function useBytes(file: BuildFile | undefined): { data: Uint8Array | null; hash: string; error: string } {
  const [loaded, setLoaded] = useState({ data: null as Uint8Array | null, hash: '', error: '' });
  useEffect(() => {
    let current = true;
    setLoaded({ data: null, hash: '', error: '' });
    if (!file) return;
    fileBytes(file)
      .then(async (data) => {
        const hash = file.sha256 ?? (await sha256Hex(data));
        if (current) setLoaded({ data, hash, error: '' });
      })
      .catch((e: unknown) => current && setLoaded({ data: null, hash: '', error: messageOf(e) }));
    return () => {
      current = false;
    };
  }, [file]);
  return loaded;
}

/** What is about to be written, as the command line's dry run says it; or why it is refused. */
interface Plan {
  lines: string[];
  /** Why the image would not work with Icom's loader; empty when it would. */
  refused: string[];
}

/** The plan for the main unit's `data` (null: Icom's firmware). */
function mainPlanOf(data: Uint8Array, label: string, stock: Id5100Stock): Plan {
  let image: Uint8Array;
  try {
    image = mainImage(data, stock.main);
  } catch (e) {
    return { lines: [], refused: [messageOf(e)] };
  }
  const refused = mainProblems(image, stock.main).map((problem) => t(problem));
  if (refused.length > 0) return { lines: [], refused };
  const blocks = mainPlan(image).length;
  return {
    refused,
    lines: [
      // i18n: {file} is the image's file name, or "Icom's firmware"
      t('Main unit (RX610): {file}', { file: label }),
      // i18n: {sum} is four hex digits, {version} a version such as "1.21-E00"
      t('Sum {sum}, version for the loader "{version}"', {
        sum: `0x${sum16(image).toString(16).padStart(4, '0')}`,
        version: mainVersion(image),
      }),
      // i18n: {blocks} is a number of blocks, {size} such as "237 KB"
      t('Writes {blocks} blocks of 256 bytes ({size}) in 0xFFF00000-0xFFFFBFFF; blank blocks stay erased.', {
        blocks,
        size: formatSize(blocks * 256),
      }),
      t('Never writes 0xFFFFC000-0xFFFFFFFF: Icom’s boot code and update loader.'),
    ],
  };
}

/** The plan for the head's `data`. */
function headPlanOf(data: Uint8Array, label: string, stock: Id5100Stock): Plan {
  let image: Uint8Array;
  try {
    image = headImage(data, stock.head);
  } catch (e) {
    return { lines: [], refused: [messageOf(e)] };
  }
  const refused = headProblems(image, stock.head).map((problem) => t(problem));
  if (refused.length > 0) return { lines: [], refused };
  const blocks = headPlan(image).length;
  return {
    refused,
    lines: [
      t('Head (STM32F101): {file}', { file: label }),
      // i18n: {sum} is four hex digits, {version} a version such as "1.21-E00"
      t('Sum {sum}, version for the loader "{version}"', {
        sum: `0x${sum16(image).toString(16).padStart(4, '0')}`,
        version: headVersionSent(image) ?? '',
      }),
      // i18n: {blocks} is a number of blocks, {size} such as "237 KB"
      t('Writes {blocks} blocks of 128 bytes ({size}) in 0x08004000-0x080BF7FF; blank blocks stay erased.', {
        blocks,
        size: formatSize(blocks * 128),
      }),
      t('Never writes 0x08000000-0x08003FFF (Icom’s loader) or 0x080BF800 on (the head’s calibration).'),
    ],
  };
}

/** The ID-5100's flash step. */
export function Id5100Step(props: Props) {
  const { radio, build, env, supported, allowed, onBusy, store } = props;
  const files = useMemo(() => id5100Files(build.files), [build]);
  const main = useBytes(files.main);
  const head = useBytes(files.head);
  const ports: Id5100Ports = useMemo(() => id5100Ports(env, radio), [env, radio]);

  const [updater, setUpdater] = useState<Updater | null>(null);
  const [updaterError, setUpdaterError] = useState('');
  const [action, setAction] = useState<Id5100Action>(
    files.main ? 'install' : files.head ? 'flash-head' : 'versions',
  );
  const [mainEntry, setMainEntry] = useState<MainEntry>('none');
  const [headRoute, setHeadRoute] = useState<HeadRoute>('main');
  const [headEntry, setHeadEntry] = useState<HeadEntry>('none');
  const [eeprom, setEeprom] = useState<Eeprom | null>(null);
  const [eepromError, setEepromError] = useState('');
  const [saved, setSaved] = useState<Saved | null>(null);

  const [status, setStatus] = useState<Status>('idle');
  const [outcome, setOutcome] = useState<{ action: Id5100Action; result: Id5100Outcome } | null>(null);
  const [message, setMessage] = useState('');
  const [english, setEnglish] = useState('');
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [progress, setProgress] = useState<Progress>({ phase: 'connect', done: 0, total: 1 });
  const [log, setLog] = useState<string[]>([]);
  const [startedAt, setStartedAt] = useState(0);
  const running = status === 'running';

  // The simulated radio comes with stand-ins for Icom's images: no updater to give.
  useEffect(() => {
    if (!env.simulated) return;
    void import('../sim/env.ts').then((sim) => setUpdater({ stock: sim.simulatedId5100Stock(), file: null }));
  }, [env]);

  /** Takes Icom's updater, the zip or the .exe in it, and checks it as the command line does. */
  const takeUpdater = async (file: File) => {
    setUpdaterError('');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      setUpdater({ stock: await stockFromUpdater(bytes), file: file.name });
    } catch (e) {
      setUpdater(null);
      setUpdaterError(messageOf(e));
    }
  };

  /** Takes an EEPROM backup from a file, or from those this browser keeps. */
  const takeEeprom = async (name: string, bytes: Uint8Array) => {
    setEepromError('');
    try {
      setEeprom({ name, data: await eepromOf(bytes, env.simulated) });
    } catch (e) {
      setEeprom(null);
      setEepromError(messageOf(e));
    }
  };
  const stored = props.records.filter((record) => record.manifest.radio === radio.id);

  /** Saves an EEPROM read as a backup: a download first, then a copy in this browser. */
  const keep = async (data: Uint8Array): Promise<string> => {
    const read = await eepromBackup(data, env.simulated);
    const { name, zip, manifest } = await makeBundle(ID5100, read, 'openrtx-firmware', new Date());
    saveFile(name, zip);
    // The page writes it back in this step, not from the list of backups, where a
    // restore means firmware: so the list does not offer to.
    const kept = await store.save({ name, manifest, restorable: false, size: zip.length, zip });
    if (kept) props.onStored();
    setSaved({ name, zip, kept });
    setEeprom({ name, data });
    return name;
  };

  const mainLabel = files.main?.name ?? '';
  const headLabel = files.head?.name ?? '';
  const stockLabel = t('Icom’s firmware');
  const plan: Plan | null = !updater
    ? null
    : action === 'install' || action === 'flash-main'
      ? main.data && mainPlanOf(main.data, mainLabel, updater.stock)
      : action === 'stock-main'
        ? mainPlanOf(updater.stock.main, stockLabel, updater.stock)
        : action === 'flash-head'
          ? head.data && headPlanOf(head.data, headLabel, updater.stock)
          : action === 'stock-head'
            ? headPlanOf(updater.stock.head, stockLabel, updater.stock)
            : null;
  const needsUpdater = writesMain(action) || writesHead(action);
  const needsEeprom = action === 'restore-backup' || action === 'eeinit';
  const ready = (!needsUpdater || (!!plan && plan.refused.length === 0)) && (!needsEeprom || eeprom !== null);

  /** Runs the chosen action; `checkOnly` stops after the loader's checks. */
  const run = async (checkOnly: boolean) => {
    if (running || !ready) return;
    const lines: string[] = [];
    const say = (line: string) => {
      lines.push(line);
      setLog([...lines]);
    };
    const paint = paintGate();
    let started = false;
    /** The radio was picked: from here on it is being talked to. */
    const begin = () => {
      if (started) return;
      started = true;
      setStatus('running');
      onBusy(true);
      setStartedAt(Date.now());
      setProgress({ phase: 'connect', done: 0, total: 1 });
    };
    const picked: Id5100Ports = {
      main: async () => {
        const port = await ports.main();
        begin();
        return port;
      },
      head: async (entry) => {
        const port = await ports.head(entry);
        begin();
        return port;
      },
    };
    setMessage('');
    setEnglish('');
    setOutcome(null);
    setCancelled(false);
    setLog([]);
    const image =
      action === 'install' || action === 'flash-main'
        ? main.data
        : action === 'flash-head'
          ? head.data
          : null;
    try {
      say(`Action: ${action}${checkOnly ? ' (check only)' : ''}`);
      if (writesMain(action)) say(`Into the loader: ${mainEntry}`);
      if (writesHead(action))
        say(`Head: ${headRoute === 'main' ? 'through the main unit' : `cable, ${headEntry}`}`);
      const result = await runId5100(
        {
          action,
          checkOnly,
          mainEntry,
          headRoute,
          headEntry,
          stock: updater?.stock ?? null,
          image,
          eeprom: eeprom?.data ?? null,
        },
        {
          ctx: {
            log: say,
            sleep: (ms) => env.sleep(ms),
            progress: (p) => {
              if (paint(p)) setProgress(p);
            },
          },
          ports: picked,
          restarted: () => new Promise((answer) => setPrompt({ kind: 'break', answer })),
          backedUp: async (data) => {
            const name = await keep(data);
            say(`Saved ${name}`);
            return new Promise((answer) => setPrompt({ kind: 'eeinit', name, answer }));
          },
        },
      );
      if (result.kind === 'backed-up') say(`Saved ${await keep(result.eeprom)}`);
      if (
        (result.kind === 'written' || result.kind === 'installed') &&
        (action === 'install' || action === 'flash-main' || action === 'flash-head')
      ) {
        lastFlashed.set(radio.id, { label: build.label, sha: build.sha, at: new Date().toISOString() });
      }
      setProgress({ phase: 'done', done: 1, total: 1 });
      say('Finished.');
      setOutcome({ action, result });
      setStatus(started ? 'done' : 'idle');
    } catch (e) {
      if (!started && isChooserCancel(e)) {
        setCancelled(true);
        setStatus('idle');
        return;
      }
      say(`Failed: ${englishOf(e)}`);
      setMessage(messageOf(e));
      setEnglish(englishOf(e));
      setOutcome(null);
      setStatus('error');
    } finally {
      setPrompt(null);
      if (started) onBusy(false);
    }
  };

  /** Answers the question the action waits on. */
  const answer = (yes: boolean) => {
    prompt?.answer(yes);
    setPrompt(null);
  };

  const missing = (id: Id5100Action): boolean =>
    ((id === 'install' || id === 'flash-main') && !files.main) || (id === 'flash-head' && !files.head);

  /** A report of the action that just failed. */
  const failure: ReportDraft = {
    outcome: 'failed',
    step: 'flash',
    radio: { id: radio.id, name: radio.name },
    firmware: {
      label: build.label,
      file: [files.main?.name, files.head?.name].filter(Boolean).join(' + '),
      sha256: [main.hash, head.hash].filter(Boolean).join(' + '),
      commit: build.sha,
      date: build.date,
      url: build.url,
    },
    error: `${action}: ${english || message}`,
    log,
  };

  return (
    <div class="flex flex-col gap-5" data-testid="id5100-step">
      <div class="flex items-center gap-4 rounded-box bg-base-200 p-4">
        <RadioArt id={radio.id} class="h-20 w-44 flex-none" />
        <div class="flex min-w-0 flex-col gap-1">
          <div class="text-lg font-medium">
            {/* i18n: {build} is a build's name ("v0.4.2", "PR #588"), {radio} a radio model. */}
            {t('{build} for the {radio}', { build: build.label, radio: radio.name })}
          </div>
          {[
            { file: files.main, bytes: main, part: t('Main unit (RX610)'), testid: 'id5100-main-file' },
            { file: files.head, bytes: head, part: t('Head (STM32F101)'), testid: 'id5100-head-file' },
          ].map(({ file, bytes, part, testid }) => (
            <div class="text-sm break-all text-base-content/80" key={testid} data-testid={testid}>
              {part}:{' '}
              {file ? (
                <>
                  <code>{file.name}</code> · {formatSize(file.size)}
                  {bytes.hash && <> · SHA-256 {bytes.hash.slice(0, 12)}…</>}
                </>
              ) : (
                t('not in this build')
              )}
              {bytes.error && <span class="text-warning"> · {bytes.error}</span>}
            </div>
          ))}
          <div class="text-sm text-base-content/80">
            <BuildFacts build={build} testid="flash-build" />
          </div>
        </div>
      </div>

      {radio.flashNotes && (
        <ul class="flex list-disc flex-col gap-1 ps-5" data-testid="flash-notes">
          {radio.flashNotes.map((n) => (
            <li key={n}>{t(n)}</li>
          ))}
        </ul>
      )}

      <section class="flex flex-col gap-3" data-testid="id5100-updater">
        <h3 class="font-medium text-primary">{t('Icom’s updater')}</h3>
        {updater ? (
          <Notice tone="success" testid="id5100-updater-ok">
            {updater.file
              ? // i18n: {file} is the name of the file the person gave, {version} Icom's name for the release ("Release E7")
                t(
                  '{file}: Icom’s {version}, checked. Its images and the programs Icom’s loader runs are ready.',
                  {
                    file: updater.file,
                    version: ICOM_UPDATER.version,
                  },
                )
              : t('Simulator: stand-ins take the place of Icom’s updater. Nothing of Icom’s is used.')}
          </Notice>
        ) : (
          <>
            <p>
              {/* i18n: {version} is Icom's name for the release ("Release E7"), {file} the name of Icom's zip */}
              {rich(
                'Writing either part needs Icom’s ID-5100 firmware updater ({version}): the programs Icom’s loader runs, its boot block and its stock firmware come from it, and nothing of Icom’s is on this page. Download <b>{file}</b> from <a>Icom’s download page</a>, under the terms there (you use it at your own risk), and give it to the page here. It stays on this computer.',
                {
                  b: (c) => <code>{c}</code>,
                  a: (c) => (
                    <Out href={ICOM_UPDATER.page} testid="id5100-icom-page">
                      {c}
                    </Out>
                  ),
                },
                { version: ICOM_UPDATER.version, file: ICOM_UPDATER.file },
              )}
            </p>
            <DropZone onFile={(f) => void takeUpdater(f)} accept=".zip,.exe">
              {t('Drop {file} here', { file: ICOM_UPDATER.file })}
            </DropZone>
          </>
        )}
        {updaterError && (
          <Notice tone="warning" role="alert" testid="id5100-updater-error">
            {updaterError}
          </Notice>
        )}
      </section>

      <Choices
        legend={t('What to do')}
        value={action}
        testid="id5100-action"
        disabled={running}
        options={ACTIONS.map((a) => ({
          id: a.id,
          label: tc('what the ID-5100 step does', a.label),
          note: missing(a.id) ? t('This build has no file for it.') : t(a.note),
          disabled: missing(a.id),
        }))}
        onChange={(next) => {
          setAction(next);
          setOutcome(null);
          setStatus('idle');
          setMessage('');
        }}
      />

      {action === 'install' && (
        <div class="flex flex-col gap-1" data-testid="id5100-install-steps">
          <p>{t('The first install on the main unit, in four steps:')}</p>
          <ol class="flex list-decimal flex-col gap-1 ps-5">
            <li>{t('flash {file} through Icom’s loader', { file: mainLabel })}</li>
            <li>{t('wait for OpenRTX to start')}</li>
            <li>{t('read the EEPROM twice and save it as a backup zip in your downloads')}</li>
            <li>{t('let OpenRTX set up its part of the EEPROM')}</li>
          </ol>
          <p class="text-sm text-muted">{t('Then flash the head.')}</p>
        </div>
      )}

      {writesMain(action) && (
        <Choices
          legend={t('How the main unit gets to Icom’s loader')}
          value={mainEntry}
          testid="id5100-entry"
          disabled={running}
          options={[
            {
              id: 'none',
              label: t('It is in update mode already'),
              note: t(
                'Icom’s firmware, put in firmware-update mode with QUICK and Power; or a main unit whose update was cut short.',
              ),
            },
            {
              id: 'cat',
              label: t('Send CAT LD; to OpenRTX'),
              note: t('The main unit runs OpenRTX: it restarts into Icom’s loader by itself.'),
            },
            {
              id: 'break',
              label: t('Hold a break through a restart'),
              note: t(
                'The main unit runs an OpenRTX that does not answer. The page holds the [DATA] line in break while you unplug the DC cable and plug it in again. The USB-serial adapter must be able to send a break.',
              ),
            },
          ]}
          onChange={setMainEntry}
        />
      )}

      {writesHead(action) && (
        <>
          <Choices
            legend={t('How the head is reached')}
            value={headRoute}
            testid="id5100-route"
            disabled={running}
            options={[
              {
                id: 'main',
                label: t('Through the main unit'),
                note: t('The head stays on the main unit; the same [DATA] cable as for the main unit.'),
              },
              {
                id: 'cable',
                label: t('Over the head’s own cable'),
                note: t('A 3.3 V USB-TTL adapter on the head’s 6P6C jack.'),
              },
            ]}
            onChange={setHeadRoute}
          />
          {headRoute === 'cable' && (
            <Choices
              legend={t('What the head runs now')}
              value={headEntry}
              testid="id5100-head-entry"
              disabled={running}
              options={[
                {
                  id: 'none',
                  label: t('It is in its loader already'),
                  note: t('An erased head, or one whose update was cut short.'),
                },
                { id: 'openrtx', label: t('OpenRTX') },
                { id: 'stock', label: t('Icom’s firmware') },
              ]}
              onChange={setHeadEntry}
            />
          )}
        </>
      )}

      {needsEeprom && (
        <div class="flex flex-col gap-3" data-testid="id5100-eeprom">
          <h3 class="font-medium">{t('The EEPROM backup')}</h3>
          {action === 'restore-backup' ? (
            <p>
              {t(
                'Sends it in 64-byte lines; the radio rewrites only those that differ. Then reads it all back. Never sends 0x3FB00-0x3FFFF, Icom’s calibration page.',
              )}
            </p>
          ) : (
            <p>
              {t(
                'This lets OpenRTX write its settings and memories over the lower half of the EEPROM, where Icom’s are. The backup named is the way back; it must be of this radio, which is checked by its calibration.',
              )}
            </p>
          )}
          {eeprom ? (
            <div
              class="flex flex-wrap items-center gap-3 rounded-box border border-success p-3"
              role="status"
            >
              <span class="badge badge-sm badge-success">
                {tc('badge on a file that was loaded', 'Loaded')}
              </span>
              <code class="break-all" data-testid="id5100-eeprom-name">
                {eeprom.name}
              </code>
              <button
                class="btn btn-ghost btn-sm ms-auto"
                type="button"
                disabled={running}
                data-testid="id5100-eeprom-another"
                onClick={() => setEeprom(null)}
              >
                {t('Choose another')}
              </button>
            </div>
          ) : (
            <>
              {stored.length > 0 && (
                <label class="flex max-w-md flex-col gap-1 text-sm">
                  {t('A backup kept in this browser')}
                  <select
                    class="select w-full"
                    data-testid="id5100-eeprom-stored"
                    value=""
                    onChange={(e) => {
                      const name = e.currentTarget.value;
                      void store.get(name).then((copy) => copy && takeEeprom(copy.name, copy.zip));
                    }}
                  >
                    <option value="">{t('Choose a backup…')}</option>
                    {stored.map((record) => (
                      <option key={record.name} value={record.name}>
                        {record.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <DropZone
                onFile={(f) => void f.arrayBuffer().then((b) => takeEeprom(f.name, new Uint8Array(b)))}
                accept=".zip,.bin"
              >
                {t('Drop an EEPROM backup here: the zip this page or the command line saved')}
              </DropZone>
            </>
          )}
          {eepromError && (
            <Notice tone="warning" role="alert" testid="id5100-eeprom-error">
              {eepromError}
            </Notice>
          )}
        </div>
      )}

      {plan && plan.refused.length > 0 && (
        <Notice tone="warning" role="alert" testid="id5100-refused">
          <p>
            {/* i18n: {file} is the image's file name, or "Icom's firmware" */}
            {t('Refused: {file} would not work with Icom’s loader. Nothing was sent to the radio.', {
              file: writesMain(action)
                ? action === 'stock-main'
                  ? stockLabel
                  : mainLabel
                : action === 'stock-head'
                  ? stockLabel
                  : headLabel,
            })}
          </p>
          <ul class="mt-1 flex list-disc flex-col gap-1 ps-5 text-sm">
            {plan.refused.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      )}
      {plan?.refused.length === 0 && (
        <ul class="flex flex-col gap-1 font-mono text-sm" data-testid="id5100-plan">
          {plan.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}

      <Setup action={action} headRoute={headRoute} mainEntry={mainEntry} />

      {!supported ? (
        <Notice tone="info" testid="unsupported">
          {t(
            'This browser has no {api}, which the page needs to talk to this radio. Use Chrome or Edge on a computer, or flash it yourself with the file below.',
            { api: 'Web Serial' },
          )}
        </Notice>
      ) : !allowed ? (
        <ExperimentalGate radio={radio} onTurnOn={() => props.onExperimental(true)} />
      ) : (
        <>
          <p class="flex flex-wrap items-center gap-2 text-sm" data-testid="experimental-note">
            <span class="badge badge-outline badge-warning badge-sm">
              {tc('badge: flashing this radio was not checked on hardware', 'Not checked yet')}
            </span>
            <span>{t('Experimental flashing is on.')}</span>
            <button
              class="link link-primary"
              type="button"
              disabled={running}
              data-testid="turn-off-experimental"
              onClick={() => props.onExperimental(false)}
            >
              {tc('button: turn experimental flashing off', 'Turn off')}
            </button>
          </p>

          {prompt?.kind === 'break' && (
            <Notice tone="warning" role="alert" testid="id5100-break">
              <div class="flex flex-col gap-3">
                <p>
                  {t(
                    'The [DATA] line is held in break. Unplug the radio’s DC cable, wait a minute (the main unit runs on for a while), and plug it in again.',
                  )}
                </p>
                <div class="flex flex-wrap gap-2">
                  <button
                    class="btn btn-primary"
                    type="button"
                    data-testid="id5100-break-done"
                    onClick={() => answer(true)}
                  >
                    {t('It is plugged in again')}
                  </button>
                  <button
                    class="btn"
                    type="button"
                    data-testid="id5100-break-stop"
                    onClick={() => answer(false)}
                  >
                    {t('Stop')}
                  </button>
                </div>
              </div>
            </Notice>
          )}
          {prompt?.kind === 'eeinit' && (
            <Notice tone="info" role="status" testid="id5100-eeinit-ask">
              <div class="flex flex-col gap-3">
                <p>
                  {/* i18n: {path} is the backup file's name */}
                  {t('The backup is in {path}. Set up the EEPROM for OpenRTX now?', { path: prompt.name })}
                </p>
                <p class="text-sm">{t('Keep it, and keep it private: it is specific to your radio.')}</p>
                <div class="flex flex-wrap gap-2">
                  <button
                    class="btn btn-primary"
                    type="button"
                    data-testid="id5100-eeinit-now"
                    onClick={() => answer(true)}
                  >
                    {t('Set it up now')}
                  </button>
                  <button
                    class="btn"
                    type="button"
                    data-testid="id5100-eeinit-later"
                    onClick={() => answer(false)}
                  >
                    {t('Later')}
                  </button>
                </div>
              </div>
            </Notice>
          )}

          {status === 'error' && (
            <Notice tone="error" role="alert" testid="id5100-error">
              <p>
                {writesMain(action)
                  ? // i18n: {message} is a sentence or more saying what went wrong
                    t(
                      'Failed: {message} Icom’s boot code is untouched. Switch the radio off and on and run this again: a main unit whose update was cut short starts in Icom’s loader and takes the next one.',
                      { message },
                    )
                  : writesHead(action)
                    ? // i18n: {message} is a sentence or more saying what went wrong
                      t(
                        'Failed: {message} Icom’s head loader is untouched. Switch the head off and on and run this again with “It is in its loader already”: a head whose update was cut short starts in its loader.',
                        { message },
                      )
                    : message}
              </p>
              {writesMain(action) && mainEntry === 'none' && (
                <p class="mt-1 text-sm">
                  {t(
                    'If the main unit runs OpenRTX and does not answer, choose “Send CAT LD; to OpenRTX” (or the break) above.',
                  )}
                </p>
              )}
            </Notice>
          )}
          {status === 'done' && outcome && (
            <Result action={outcome.action} result={outcome.result} saved={saved} />
          )}
          {status === 'done' && outcome?.action === 'install' && (
            <div>
              <button
                class="btn"
                type="button"
                data-testid="id5100-next-head"
                disabled={!files.head}
                onClick={() => {
                  setAction('flash-head');
                  setStatus('idle');
                  setOutcome(null);
                }}
              >
                {t('Next: the head')}
              </button>
            </div>
          )}

          {!running && <ChooserHint radio={radio} />}
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button
              class="btn btn-primary"
              type="button"
              disabled={!ready || running}
              data-testid="id5100-run"
              onClick={() => void run(false)}
            >
              {running && <span class="loading loading-spinner loading-sm" data-testid="spinner" />}
              {running ? t('Working…') : runLabel(action)}
            </button>
            {(writesMain(action) || writesHead(action)) && action !== 'install' && (
              <button
                class="btn"
                type="button"
                disabled={!ready || running}
                data-testid="id5100-check"
                onClick={() => void run(true)}
              >
                {t('Check with the loader only')}
              </button>
            )}
            {running && <span class="text-sm">{t('Do not unplug or switch off the radio.')}</span>}
            {!running && needsUpdater && !updater && (
              <span class="text-sm text-muted">{t('Give the page Icom’s updater first.')}</span>
            )}
            {!running && needsEeprom && !eeprom && (
              <span class="text-sm text-muted">{t('Choose the EEPROM backup first.')}</span>
            )}
          </div>
          {(writesMain(action) || writesHead(action)) && action !== 'install' && (
            <p class="text-sm text-muted">
              {t(
                'Checking connects and runs the loader’s checks (model, loader generation, version), then stops before anything is erased.',
              )}
            </p>
          )}
          {cancelled && <ChooserHelp radio={radio} purpose="flash" />}
          {status !== 'idle' && (
            <Activity
              progress={progress}
              running={running}
              failed={status === 'error'}
              log={log}
              startedAt={startedAt}
            />
          )}
          {status === 'error' && <StillFailing radio={radio} purpose="flash" report={failure} />}
        </>
      )}

      <details
        class="collapse-arrow collapse border border-separator"
        data-testid="other-tool"
        open={!supported}
      >
        <summary class="collapse-title min-h-0 py-2 text-sm">{t('Use another tool instead')}</summary>
        <div class="collapse-content flex flex-col gap-3">
          <p>
            {rich('The command line does the same, with the same checks: <a>openrtx-flasher id5100</a>.', {
              a: (c) => (
                <Out href="https://github.com/turnrye/openrtx-web-flasher/blob/main/docs/id5100.md">{c}</Out>
              ),
            })}
          </p>
          <pre class="overflow-x-auto rounded-box bg-base-200 p-3 font-mono text-sm" data-testid="command">
            {[
              files.main && `openrtx-flasher id5100 install ${files.main.name} --port <serial port> --write`,
              files.head &&
                `openrtx-flasher id5100 flash-head ${files.head.name} --via-main --port <serial port> --write`,
            ]
              .filter(Boolean)
              .join('\n')}
          </pre>
          <p class="text-sm text-muted">
            {/* i18n: {tool} is the name of Icom's program */}
            {rich(
              '<a>{tool}</a> puts the original firmware back.',
              {
                a: (c) => <Out href={radio.manual.url}>{c}</Out>,
              },
              { tool: t(radio.manual.tool) },
            )}
          </p>
          <div class="flex flex-wrap items-center gap-2">
            {files.main && <Download file={files.main} />}
            {files.head && <Download file={files.head} />}
          </div>
        </div>
      </details>
    </div>
  );
}

/** The words on the button that runs `action`. */
function runLabel(action: Id5100Action): string {
  switch (action) {
    case 'install':
      return t('Install');
    case 'flash-main':
    case 'flash-head':
      return t('Write to the radio');
    case 'stock-main':
    case 'stock-head':
      return t('Write Icom’s firmware');
    case 'versions':
      return t('Read the versions');
    case 'backup':
      return t('Back up now');
    case 'restore-backup':
      return t('Write the backup');
    case 'eeinit':
      return t('Set up the EEPROM');
  }
}

/** How to connect the radio for `action`, as the command line says it. */
function Setup(props: { action: Id5100Action; headRoute: HeadRoute; mainEntry: MainEntry }) {
  const { action, headRoute, mainEntry } = props;
  const points: ComponentChildren[] = [];
  if (writesHead(action)) {
    points.push(
      headRoute === 'main'
        ? t(
            'The head stays on the main unit, whose [DATA] jack goes to the computer through a USB-serial adapter. The main unit must be switched on and run Icom’s firmware or OpenRTX: it passes everything on to the head, then restarts.',
          )
        : t(
            'Unplug the head from the main unit and connect its 6P6C jack to a 3.3 V USB-TTL adapter: pin 4 (head TX) to the adapter’s RX, pin 5 (head RX) to its TX, pin 3 to ground, and 8 V from a bench supply on pin 6. Check the pins with a meter first: which end of the jack is pin 1 is not yet confirmed.',
          ),
    );
  } else {
    points.push(t('Connect the radio’s [DATA] jack (RS-232) to the computer through a USB-serial adapter.'));
    if (action === 'versions' || (writesMain(action) && mainEntry === 'none')) {
      points.push(
        t(
          'With Icom firmware, enter firmware-update mode: set both sides’ VOL and SQL controls to 9 o’clock, touch and hold QUICK, then hold Power to turn on; the backlight blinks. A main unit running OpenRTX, or one whose update was interrupted, takes the update at any time.',
        ),
      );
    } else if (!writesMain(action)) {
      points.push(t('The main unit runs OpenRTX, switched on as usual.'));
    }
  }
  return (
    <div class="flex flex-col gap-1" data-testid="id5100-setup">
      <h3 class="font-medium">{t('Connect the radio')}</h3>
      <ul class="flex list-disc flex-col gap-1 ps-5">
        {points.map((point, i) => (
          <li key={i}>{point}</li>
        ))}
      </ul>
    </div>
  );
}

/** What an action that went through ended with. */
function Result(props: { action: Id5100Action; result: Id5100Outcome; saved: Saved | null }) {
  const { action, result, saved } = props;
  const savedLine = saved && (
    <p data-testid="id5100-saved">
      {saved.kept
        ? // i18n: {file} is the backup's file name, {size} its size ("1.2 MB").
          rich(
            'Saved <b>{file}</b> ({size}) to your downloads, and kept a copy in this browser. <a>Save it again</a>',
            {
              b: (c) => <span class="break-all">{c}</span>,
              a: (c) => (
                <button
                  class="link link-primary"
                  type="button"
                  onClick={() => saveFile(saved.name, saved.zip)}
                >
                  {c}
                </button>
              ),
            },
            { file: saved.name, size: formatSize(saved.zip.length) },
          )
        : rich(
            'Saved <b>{file}</b> ({size}) to your downloads. <a>Save it again</a>',
            {
              b: (c) => <span class="break-all">{c}</span>,
              a: (c) => (
                <button
                  class="link link-primary"
                  type="button"
                  onClick={() => saveFile(saved.name, saved.zip)}
                >
                  {c}
                </button>
              ),
            },
            { file: saved.name, size: formatSize(saved.zip.length) },
          )}
    </p>
  );
  let body: ComponentChildren;
  switch (result.kind) {
    case 'stopped':
      body = <p>{t('Stopped. Nothing was sent to the radio.')}</p>;
      break;
    case 'checked':
      body = (
        <p>
          {writesHead(action)
            ? t(
                'The loader accepted the image. Nothing was erased; switch the head off and on to leave its loader.',
              )
            : t('The loader accepted the image. Nothing was erased; the radio leaves its loader by itself.')}
        </p>
      );
      break;
    case 'written':
      body = writesHead(action) ? (
        <p>{t('Done. The head restarts with the new firmware.')}</p>
      ) : (
        <>
          <p>{t('Done. The main unit restarts in about 2 seconds.')}</p>
          {action === 'flash-main' && (
            <p>
              {t(
                'Before anything else writes its EEPROM, back it up: choose “Back up the EEPROM” above. OpenRTX leaves Icom’s data alone until it is set up.',
              )}
            </p>
          )}
        </>
      );
      break;
    case 'installed':
      body = (
        <>
          {savedLine}
          <p>
            {result.setUp
              ? t('OpenRTX set up its part of the EEPROM. Icom’s calibration page is untouched.')
              : t(
                  'The EEPROM was not set up: OpenRTX leaves it alone. Choose “Set up the EEPROM for OpenRTX” with this backup when you are ready.',
                )}
          </p>
          <p>{t('The main unit is done. Next, the head.')}</p>
        </>
      );
      break;
    case 'versions':
      body = (
        <>
          <p>{t('Firmware versions reported by the radio:')}</p>
          <ul class="flex list-disc flex-col gap-1 ps-5 font-mono text-sm" data-testid="id5100-versions">
            <li>{t('Main unit (RX610): {version}', { version: result.versions.main })}</li>
            <li>{t('Controller head (STM32F101): {version}', { version: result.versions.controller })}</li>
            <li>{t('SUB (H8S/2000): {version}', { version: result.versions.sub })}</li>
            <li>{t('DSP (TMS320C5517): {version}', { version: result.versions.dsp })}</li>
          </ul>
          <p>{t('Read-only query complete. Nothing was erased or written.')}</p>
        </>
      );
      break;
    case 'backed-up':
      body = (
        <>
          {savedLine}
          <p>{t('Keep it, and keep it private: it is specific to your radio.')}</p>
        </>
      );
      break;
    case 'restored':
      body = (
        <p>
          {/* i18n: {lines} is a number of lines of the backup */}
          {t(
            'Done: {lines} lines of 64 bytes rewritten, and the EEPROM holds the backup. Switch the radio off and on.',
            { lines: result.lines },
          )}
        </p>
      );
      break;
    case 'set-up':
      body = <p>{t('OpenRTX set up its part of the EEPROM. Icom’s calibration page is untouched.')}</p>;
      break;
  }
  return (
    <Notice tone={result.kind === 'stopped' ? 'info' : 'success'} role="status" testid="id5100-done">
      <div class="flex flex-col gap-2" data-outcome={result.kind}>
        {body}
      </div>
    </Notice>
  );
}
