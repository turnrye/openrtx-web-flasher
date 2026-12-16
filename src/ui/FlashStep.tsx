// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The last step: write the firmware from the browser, or hand over the file and the
 * command for the usual tool.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { siteUrl } from '../base.ts';
import { isChooserCancel, type DeviceEnv } from '../devices.ts';
import { asksForSuccess } from '../feedback.ts';
import {
  companionsFor,
  fileBytes,
  saveFile,
  sha256Hex,
  type Build,
  type BuildFile,
} from '../firmware/builds.ts';
import { rich, t, tc } from '../i18n/index.ts';
import { flashDevice, type PickedDevice, type Purpose } from '../flash/run.ts';
import { englishOf, WrongRadioError, type Progress, type Segment } from '../flash/types.ts';
import { apiFor, backupFor, filesFor, type Radio } from '../radios.ts';
import { lastFlashed, type Flashed } from '../settings.ts';
import { Activity, paintGate } from './Activity.tsx';
import { BuildFacts, describeBuild } from './BuildFacts.tsx';
import { ChooserHelp, ChooserHint } from './Chooser.tsx';
import { formatDate, formatSize, Notice, Out } from './common.tsx';
import { ExperimentalGate } from './Experimental.tsx';
import { RadioArt } from './RadioArt.tsx';
import { CopyReport, ReportLink, ReportNote, StillFailing, type ReportDraft } from './Report.tsx';
import { OtherTools } from './UseInstead.tsx';

/** Where a flash attempt stands. */
type Status = 'idle' | 'running' | 'done' | 'error';

interface Props {
  radio: Radio;
  build: Build;
  /** The file of `build` that goes onto `radio`. */
  file: BuildFile;
  env: DeviceEnv;
  /** Whether this browser can talk to this radio at all. */
  supported: boolean;
  /** Whether writing to this radio is allowed: it was checked on hardware, or experimental flashing is on. */
  allowed: boolean;
  /** Turns experimental flashing on or off. */
  onExperimental: (on: boolean) => void;
  /** Returns the device for a purpose, opening the browser's chooser when needed. */
  getDevice: (purpose: Purpose) => Promise<PickedDevice>;
  /** Forgets the device, after an error that may mean it went away. */
  dropDevice: () => void;
  /** Tells the page the radio is being written, so nothing else starts. */
  onBusy: (busy: boolean) => void;
  /** How the backup step ended, for a report: "saved, complete", "skipped". */
  backupSummary?: string;
  /** The ID of the radio, when the backup step read it. */
  radioId?: string | null;
  /** Starts over for a second radio of the same model. */
  onAnother: () => void;
}

const API_NAME = { usb: 'WebUSB', serial: 'Web Serial', hid: 'WebHID' } as const;

/** The row of buttons and notes under a step's text. */
const ACTIONS = 'flex flex-wrap items-center gap-x-4 gap-y-2';

/** A download link for a mirrored file, or a button for one that only exists in memory. */
export function Download({ file, primary }: { file: BuildFile; primary?: boolean }) {
  const cls = `btn h-auto min-h-(--size) py-1 break-all ${primary ? 'btn-primary' : ''}`;
  const text = t('Download {file}', { file: file.name });
  if (file.path) {
    return (
      <a class={cls} href={siteUrl(file.path)} download={file.name} data-testid="download">
        {text}
      </a>
    );
  }
  return (
    <button class={cls} type="button" data-testid="download" onClick={() => saveFile(file.name, file.data!)}>
      {text}
    </button>
  );
}

/**
 * Whether a flash that failed had begun to change the radio. Flashers report an erase or
 * write phase before they send the first such command; cskburn, whose progress is read
 * from what it prints, names the partition it is about to burn before any amount.
 */
export function beganWriting(phases: ReadonlySet<Progress['phase']>, log: readonly string[]): boolean {
  return (
    phases.has('erase') ||
    phases.has('write') ||
    phases.has('verify') ||
    log.some((line) => line.startsWith('Burning partition'))
  );
}

/** True when `build` is what `flashed` records. */
function sameBuild(flashed: Flashed | null, build: Build): flashed is Flashed {
  return !!flashed && flashed.label === build.label && flashed.sha === build.sha;
}

/** The flash step of the page. */
export function FlashStep(props: Props) {
  const { radio, build, file, env, supported, allowed, getDevice, dropDevice, onBusy } = props;
  const [data, setData] = useState<Uint8Array | null>(null);
  /** The other images this radio needs from the build, loaded and ready to write. */
  const [also, setAlso] = useState<Segment[] | null>(null);
  const [hash, setHash] = useState('');
  const [loadError, setLoadError] = useState('');
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<Progress>({ phase: 'connect', done: 0, total: 1 });
  const [message, setMessage] = useState('');
  // The same message in English, for the report and for telling what kind of failure it was.
  const [english, setEnglish] = useState('');
  /** Whether the attempt that failed had begun to erase or write. */
  const [wrote, setWrote] = useState(false);
  /** True when the flash was refused because the backup is another radio's: nothing to report. */
  const [refused, setRefused] = useState(false);
  /** True after the browser's device list was closed without a pick. */
  const [cancelled, setCancelled] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [startedAt, setStartedAt] = useState(0);

  // Load the bytes as soon as the choice is made, so the Flash click can open the
  // device chooser right away (browsers only allow that directly after a click).
  useEffect(() => {
    let current = true;
    setData(null);
    setAlso(null);
    setHash('');
    setLoadError('');
    setStatus('idle');
    setCancelled(false);
    setLog([]);
    const wanted = companionsFor(radio, build).filter((c) => c.found);
    Promise.all([fileBytes(file), ...wanted.map((c) => fileBytes(c.found!))])
      .then(async ([bytes, ...others]) => {
        const digest = file.sha256 ?? (await sha256Hex(bytes));
        if (!current) return;
        setData(bytes);
        setAlso(wanted.map((c, i) => ({ address: c.address, data: others[i] })));
        setHash(digest);
      })
      .catch((e: unknown) => current && setLoadError(e instanceof Error ? e.message : String(e)));
    return () => {
      current = false;
    };
    // The build and file objects, not their names: a file dropped again under the same
    // name is another file.
  }, [radio.id, build, file]);

  const api = apiFor(radio.method);
  const extras = filesFor(
    radio,
    build.files.map((f) => f.name),
  )
    .map((name) => build.files.find((f) => f.name === name)!)
    .filter((f) => f.name !== file.name);
  const companions = companionsFor(radio, build);
  const command = radio.manual.command?.replace('{file}', file.name).replace('{model}', radio.hidModel ?? '');
  const backup = backupFor(radio);
  const onWindows = navigator.userAgent.includes('Windows');
  /** What this browser last flashed onto this very radio, when its ID is known; else onto one of its model. */
  const onThisRadio = props.radioId ? lastFlashed.get(radio.id, props.radioId) : null;
  const before = onThisRadio ?? lastFlashed.get(radio.id);
  /** What every report about this flash says; the outcome and the message are added per link. */
  const about: Omit<ReportDraft, 'outcome'> = {
    step: 'flash',
    radio: { id: radio.id, name: radio.name },
    firmware: {
      label: build.label,
      file: [file.name, ...companions.filter((c) => c.found).map((c) => c.file)].join(' + '),
      sha256: hash,
      commit: build.sha,
      date: build.backup ? undefined : build.date,
      url: build.url,
    },
    backup: props.backupSummary,
    log,
  };

  /** Runs one flash attempt from the Flash button. */
  const flash = async () => {
    if (!data || !also) return;
    const lines: string[] = [];
    const phases = new Set<Progress['phase']>();
    const say = (line: string) => {
      lines.push(line);
      setLog([...lines]);
    };
    setMessage('');
    setEnglish('');
    setCancelled(false);
    setLog([]);
    const paint = paintGate();
    let device: PickedDevice;
    try {
      device = await getDevice('flash');
    } catch (e) {
      if (isChooserCancel(e)) {
        setCancelled(true);
        return;
      }
      setWrote(false);
      setStatus('error');
      setMessage(e instanceof Error ? e.message : String(e));
      setEnglish(englishOf(e));
      return;
    }
    setStatus('running');
    onBusy(true);
    setStartedAt(Date.now());
    setProgress({ phase: 'connect', done: 0, total: data.length });
    say(`Firmware: ${describeBuild(build)}`);
    if (build.url) say(`From: ${build.url}`);
    say(`Sending ${file.name} (${data.length} bytes) to ${radio.name}`);
    try {
      await flashDevice(
        radio,
        device,
        data,
        {
          log: say,
          sleep: (ms) => env.sleep(ms),
          progress: (p) => {
            phases.add(p.phase);
            if (paint(p)) setProgress(p);
          },
        },
        build.backup ?? null,
        also,
      );
      setProgress({ phase: 'done', done: 1, total: 1 });
      say('Finished.');
      lastFlashed.set(radio.id, {
        label: build.label,
        sha: build.sha,
        at: new Date().toISOString(),
        radioId: props.radioId ?? undefined,
      });
      setStatus('done');
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      // The radio may have dropped off; ask for it again next time.
      dropDevice();
      say(`Failed: ${englishOf(e)}`);
      setMessage(text);
      setEnglish(englishOf(e));
      setRefused(e instanceof WrongRadioError);
      setWrote(beganWriting(phases, lines));
      setStatus('error');
    } finally {
      onBusy(false);
    }
  };

  /** The link to the usual tool for this radio, around the tool's name in a sentence. */
  const toolLink = (name: ComponentChildren) => <Out href={radio.manual.url}>{name}</Out>;

  /** A report that the radio did not start after a flash the page called done. */
  const notStarted: ReportDraft = {
    ...about,
    outcome: 'failed',
    error: 'The page said done, but the radio did not start OpenRTX.',
  };

  return (
    <div class="flex flex-col gap-4" data-testid="flash-step">
      <div class="flex items-center gap-4 rounded-box bg-base-200 p-4">
        <RadioArt id={radio.id} class="h-24 w-14 flex-none" />
        <div class="flex min-w-0 flex-col gap-1">
          <div class="text-lg font-medium">
            {/* i18n: {build} is a build's name ("v0.4.2", "PR #588"), {radio} a radio model. */}
            {t('{build} for the {radio}', { build: build.label, radio: radio.name })}
          </div>
          <div class="text-sm break-all text-base-content/80">
            <code>{file.name}</code> · {formatSize(file.size)}
            {hash && <> · SHA-256 {hash.slice(0, 12)}…</>}
          </div>
          <div class="text-sm text-base-content/80">
            <BuildFacts build={build} testid="flash-build" />
          </div>
          {build.backup && (
            <div class="text-sm text-primary" data-testid="restoring">
              {t('This is a backup. Only restore it onto the radio it came from.')}
            </div>
          )}
          {companions.map((c) =>
            c.found ? (
              <div class="text-sm break-all text-base-content/80" key={c.file} data-testid="also-writes">
                {/* i18n: {file} is a file name, {what} what the file is ("DSP image"), {address} a flash address in hex. */}
                {rich(
                  '<code>{file}</code> · {size} · the {what}, written at 0x{address} in the same run',
                  { code: (content) => <code>{content}</code> },
                  {
                    file: c.file,
                    size: formatSize(c.found.size),
                    what: t(c.what),
                    address: c.address.toString(16),
                  },
                )}
              </div>
            ) : (
              <div class="text-sm text-warning" key={c.file} role="alert" data-testid="missing-companion">
                {/* i18n: {companion} and {file} are file names, {what} what the missing file is ("DSP image"). */}
                {t(
                  'This build has no {companion}. OpenRTX on the {radio} needs its {what} as well as {file}: without it the radio starts with a black screen. Use the build zip, which has both, unless this radio already runs OpenRTX.',
                  { companion: c.file, radio: radio.name, what: t(c.what), file: file.name },
                )}
              </div>
            ),
          )}
          {loadError && (
            <div class="text-warning" role="alert">
              {loadError}
            </div>
          )}
        </div>
      </div>

      {sameBuild(before, build) && status !== 'done' && (
        <Notice tone="info" testid="same-build">
          {onThisRadio
            ? // i18n: {build} is a build's name ("v0.4.2").
              t(
                '{build} is what this browser last flashed onto this radio, on {date}. Flashing it again changes nothing unless that flash went wrong.',
                { build: build.label, date: formatDate(before.at) },
              )
            : // i18n: {build} is a build's name ("v0.4.2"), {radio} a radio model.
              t(
                '{build} is what this browser last flashed onto a {radio}, on {date}. Flashing it again changes nothing unless that flash went wrong.',
                { build: build.label, radio: radio.name, date: formatDate(before.at) },
              )}
        </Notice>
      )}

      {radio.flashNotes && (
        <ul class="flex list-disc flex-col gap-1 ps-5" data-testid="flash-notes">
          {radio.flashNotes.map((n) => (
            <li key={n}>{t(n)}</li>
          ))}
        </ul>
      )}
      {radio.method === 'uf2-copy' ? (
        <>
          <p>{t('Download the file and copy it onto the USB drive that appeared.')}</p>
          <div class={ACTIONS}>
            <Download file={file} primary />
          </div>
          <p class="text-sm text-muted">{t(radio.after)}</p>
        </>
      ) : !supported ? (
        <Notice tone="info" testid="unsupported">
          {/* i18n: {api} is the name of a browser feature: WebUSB, Web Serial or WebHID. */}
          {t(
            'This browser has no {api}, which the page needs to talk to this radio. Use Chrome or Edge on a computer, or flash it yourself with the file below.',
            { api: API_NAME[api!] },
          )}
        </Notice>
      ) : !allowed ? (
        <ExperimentalGate radio={radio} onTurnOn={() => props.onExperimental(true)} />
      ) : (
        <>
          {radio.verified ? (
            <p class="flex flex-wrap items-center gap-2 text-sm" data-testid="verified">
              <span class="badge badge-success badge-sm">
                {tc('badge: flashing this radio was checked on hardware', 'Checked')}
              </span>
              <span>
                {/* i18n: {details} lists the firmware version, the computer and the date of the check. */}
                {t('Checked on a real radio: {details}.', {
                  details: [radio.verified.version, radio.verified.platform, formatDate(radio.verified.date)]
                    .filter(Boolean)
                    .join(', '),
                })}
              </span>
            </p>
          ) : (
            <p class="flex flex-wrap items-center gap-2 text-sm" data-testid="experimental-note">
              <span class="badge badge-outline badge-warning badge-sm">
                {tc('badge: flashing this radio was not checked on hardware', 'Not checked yet')}
              </span>
              <span>{t('Experimental flashing is on.')}</span>
              <button
                class="link link-primary"
                type="button"
                disabled={status === 'running'}
                data-testid="turn-off-experimental"
                onClick={() => props.onExperimental(false)}
              >
                {tc('button: turn experimental flashing off', 'Turn off')}
              </button>
            </p>
          )}
          {status === 'error' && (
            <Notice tone="error" role="alert" testid="flash-error">
              <p>{message}</p>
              {/* Some flashers say it themselves, in their own words. */}
              {!/nothing was sent/i.test(english) && (
                <p class="mt-1 text-sm" data-testid="flash-wrote">
                  {wrote
                    ? t(
                        'The radio was partly written. It may not start until a flash completes: put it in flashing mode again and try again.',
                      )
                    : t('Nothing was written to the radio.')}
                </p>
              )}
            </Notice>
          )}
          {status === 'done' && (
            <Notice tone="success" role="status" testid="done">
              <div class="flex flex-col gap-2">
                <p class="font-medium">
                  {/* i18n: {build} describes the build: "v0.4.2, commit feedc0d, built 20 Nov 2026". */}
                  {rich(
                    'Done. The {radio} now holds <b>{build}</b>.',
                    { b: (c) => <span data-testid="done-build">{c}</span> },
                    { radio: radio.name, build: describeBuild(build, true) },
                  )}
                </p>
                <p data-testid="after">
                  {build.backup
                    ? // i18n: {after} is a whole sentence: what to do with this radio after a flash.
                      t('Next: {after}', { after: t(radio.after) })
                    : // i18n: {after} is a whole sentence: what to do with this radio after a flash.
                      t('Next: {after} It should start OpenRTX.', { after: t(radio.after) })}
                </p>
              </div>
            </Notice>
          )}
          {status === 'done' && (
            <ul class="flex list-disc flex-col gap-2 ps-5" data-testid="after-flash">
              <li>
                {rich('The <a>users’ guide</a> covers the screens, the menus and M17.', {
                  a: (c) => (
                    <Out href={'https://openrtx.org/#/user_guide'} testid="after-guide">
                      {c}
                    </Out>
                  ),
                })}
              </li>
              <li data-testid="if-not-starting">
                {backup.how === 'read' && backup.restorable
                  ? // i18n: {tool} is the name of a program, such as radio_tool. “Flash again” is the button below.
                    rich(
                      'If the radio does not start: put it in flashing mode again and press “Flash again”. The way back is the manufacturer’s firmware, written with <a>{tool}</a>, or a backup this page took: restore it from the Backups list below.',
                      { a: toolLink },
                      { tool: radio.manual.tool },
                    )
                  : // i18n: {tool} is the name of a program, such as radio_tool. “Flash again” is the button below.
                    rich(
                      'If the radio does not start: put it in flashing mode again and press “Flash again”. The way back is the manufacturer’s firmware, written with <a>{tool}</a>.',
                      { a: toolLink },
                      { tool: radio.manual.tool },
                    )}
              </li>
            </ul>
          )}
          {status !== 'running' && status !== 'done' && <ChooserHint radio={radio} />}
          {onWindows && api === 'usb' && status === 'idle' && (
            <p class="text-sm text-base-content/80" data-testid="windows-driver">
              {rich(
                'On Windows the radio needs the WinUSB driver before the browser can see it. Install it once with <a>Zadig</a> while the radio is in flashing mode.',
                { a: (c) => <Out href="https://zadig.akeo.ie">{c}</Out> },
              )}
            </p>
          )}
          <div class={ACTIONS}>
            {status === 'done' && (
              <button
                class="btn h-auto min-h-(--size) py-2"
                type="button"
                data-testid="flash-another"
                onClick={props.onAnother}
              >
                {t('Flash another {radio}', { radio: radio.name })}
              </button>
            )}
            <button
              class={`btn ${status === 'done' ? 'btn-ghost' : 'btn-primary'}`}
              type="button"
              disabled={!data || !also || status === 'running'}
              data-testid="flash"
              onClick={() => void flash()}
            >
              {status === 'running' && (
                <span class="loading loading-spinner loading-sm" data-testid="spinner" />
              )}
              {status === 'running'
                ? t('Flashing…')
                : status === 'idle'
                  ? t('Connect and flash')
                  : status === 'error'
                    ? t('Try again')
                    : t('Flash again')}
            </button>
            {status === 'running' && (
              <span class="text-sm">
                {t('Do not unplug or switch off the radio, and keep this tab open.')}
              </span>
            )}
          </div>
          {cancelled && <ChooserHelp radio={radio} purpose="flash" />}
          {status === 'done' &&
            (asksForSuccess(radio.verified !== null) ? (
              // Nobody has checked this radio yet: a "worked" report is what gets it checked.
              <div
                class="flex flex-col gap-2 rounded-box border border-base-300 p-4"
                data-testid="ask-worked"
              >
                <p>
                  {t('Did the radio start OpenRTX? Your answer helps get the {radio} checked.', {
                    radio: radio.name,
                  })}
                </p>
                <div class="flex flex-wrap items-center gap-2">
                  <ReportLink
                    report={{ ...about, outcome: 'worked' }}
                    label={t('Yes, report that it worked')}
                    testid="report-worked"
                  />
                  <ReportLink report={notStarted} label={t('No, report a problem')} testid="report-failed" />
                  <CopyReport report={{ ...about, outcome: 'worked' }} />
                </div>
                <ReportNote />
              </div>
            ) : (
              // A checked radio: more successes say nothing new.
              <p class="text-sm" data-testid="ask-problem">
                {t('Not working?')}{' '}
                <ReportLink report={notStarted} label={t('Report a problem')} testid="report-failed" plain />
              </p>
            ))}
          {/* Always in the same place among its neighbours, so the console stays open when the flash ends. */}
          {status !== 'idle' && (
            <Activity
              progress={progress}
              running={status === 'running'}
              failed={status === 'error'}
              log={log}
              startedAt={startedAt}
            />
          )}
          {status === 'error' && !refused && (
            <StillFailing
              radio={radio}
              purpose="flash"
              report={{ ...about, outcome: 'failed', error: english }}
            />
          )}
        </>
      )}

      {radio.method !== 'uf2-copy' && (
        // Folded while the page can do the flashing; open when it cannot, or usually cannot.
        <details
          class="collapse-arrow collapse border border-separator"
          data-testid="other-tool"
          open={!supported || !!radio.useInstead}
        >
          <summary class="collapse-title min-h-0 py-2 text-sm">{t('Use another tool instead')}</summary>
          <div class="collapse-content flex flex-col gap-3">
            {radio.useInstead ? (
              <>
                <p>{t('Download the .bin file and write it with one of these:')}</p>
                <OtherTools tools={radio.useInstead.tools} />
              </>
            ) : (
              <>
                <p>
                  {/* i18n: {tool} is the name of a program, such as radio_tool. */}
                  {rich(
                    'Download the file and write it with <a>{tool}</a>.',
                    { a: toolLink },
                    { tool: radio.manual.tool },
                  )}
                </p>
                {command && (
                  <pre
                    class="overflow-x-auto rounded-box bg-base-200 p-3 font-mono text-sm"
                    data-testid="command"
                  >
                    {command}
                  </pre>
                )}
                {radio.manual.windows && <p class="text-sm text-muted">{t(radio.manual.windows)}</p>}
              </>
            )}
            <div class="flex flex-wrap items-center gap-2">
              <Download file={file} />
              {extras.map((f) => (
                <Download key={f.name} file={f} />
              ))}
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
