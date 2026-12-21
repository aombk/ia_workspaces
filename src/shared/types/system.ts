// Part of `src/shared/types.ts`, which re-exports it. Import from there.

/**
 * What the machine is doing, from what the OS hands to any process.
 *
 * The line this type is drawn along: **nothing here needs a driver, a helper, a
 * sensor daemon or an administrator.** CPU load, memory, uptime, free space and
 * network throughput are counters every OS keeps for everyone, and they are
 * therefore true on all three platforms with no setup and no install.
 *
 * Temperatures are the other side of that line, and how many you get depends
 * entirely on the machine. There is no portable way to read one: on Windows it
 * takes a signed kernel driver (which is what HWiNFO and LibreHardwareMonitor
 * *are*), and on Apple Silicon it takes `powermetrics` under sudo. So three
 * things are read where they are free and nothing is read where it is not —
 * every sensor Linux publishes under `hwmon`, an NVIDIA card through the
 * `nvidia-smi` that ships with its driver, and LibreHardwareMonitor's own
 * readings on Windows *if the user already runs it*. On a Windows machine with
 * none of that, there are no temperatures, and `sources.temperatureNote` says
 * so in a sentence rather than leaving an empty row to be mistaken for a bug.
 *
 * Every optional reading is `null` rather than `0` when it could not be taken,
 * and `sources` says which probes answered. A monitor that renders "0 °C" for
 * "no sensor" is worse than one that renders nothing — see `UsageReport`, which
 * refuses to show a plausible zero for the same reason.
 */
export interface SystemStats {
  /** When this sample was taken, so a stale one can be shown as stale. */
  at: number
  cpu: CpuStats
  memory: MemoryStats
  /** Seconds since the machine booted. */
  uptimeSeconds: number
  /** This app's own footprint, summed over its processes. */
  app: AppFootprint
  disks: DiskStats[]
  /** How hard the hardware under those volumes is working. Empty until sampled twice. */
  diskIo: DiskIoStats[]
  /** The storage stack's verdict per drive, where one is free to obtain. */
  health: DiskHealth[]
  /** Whatever could be read without a driver — usually nothing but Linux. */
  temperatures: TemperatureStats[]
  networks: NetworkStats[]
  /** Empty when nothing could answer — not a zeroed entry. */
  gpus: GpuStats[]
  battery: BatteryStats | null
  /** macOS's own verdict on how hot it is, where degrees are unobtainable. */
  thermalPressure: ThermalPressure | null
  /** Which optional probes answered, so the panes can say why a row is missing. */
  sources: {
    /** The tool that answered for GPUs, or null if none is installed. */
    gpu: string | null
    /** True once the platform probe has answered at least once. */
    platform: boolean
    /** What answered for disk throughput, or null where nothing did. */
    diskIo: string | null
    /** What answered for drive health. */
    health: string | null
    /** What answered for temperatures. Null on most Windows and macOS machines. */
    temperature: string | null
    /**
     * Why there are no temperatures, in a sentence, when there are none.
     *
     * The difference between a monitor that is broken and one that is telling
     * the truth about a machine that will not say. "Windows does not give a CPU
     * temperature to a program without a driver" is a complete answer; an empty
     * row is not, and invites a bug report that has no fix.
     */
    temperatureNote: string | null
  }
}

export interface CpuStats {
  model: string
  cores: number
  /**
   * Percent busy across all cores since the previous sample, or null on the
   * very first one — there is no delta to divide by yet, and 0% would be a lie
   * told at exactly the moment somebody is looking hardest.
   */
  load: number | null
  /** Per-core percentages, same rule. Empty until the second sample. */
  perCore: number[]
}

/**
 * Where the memory went, which is a harder question than "how much is left".
 *
 * `used` was `total - free` for a long time and that is the wrong subtraction
 * on every modern OS: it counts the standby cache — pages held only because
 * nothing else wanted the space yet — as memory that is gone, when it is handed
 * back the instant anything asks. On a 15 GB machine that is the difference
 * between reporting 88% and reporting 78%, and the smaller number is the true
 * one.
 *
 * The two fields under it are the ones that actually answer "where has it all
 * gone", and neither is visible in any process list:
 *
 * - **committed** is what every program has been *promised*. It routinely
 *   exceeds physical memory and that is not a fault: a promise is a ledger
 *   entry, and memory that is committed but never touched is stored nowhere at
 *   all — neither in RAM nor in the page file. What matters is this against
 *   `commitLimit`, not against `total`: Windows refuses an allocation the
 *   moment the ledger is full, so a program that runs out does not slow down,
 *   it fails.
 * - **kernel** is the driver pools. It belongs to no process, so it is missing
 *   from Task Manager's list entirely, and a leaky driver hides there.
 */
export interface MemoryStats {
  total: number
  /** Bytes in use — total minus what the OS calls *available*, not free. */
  used: number
  free: number
  /**
   * Free plus everything reclaimable. The number worth worrying about, and the
   * one Task Manager calls "Available". Null where the platform will not say.
   */
  available: number | null
  /** What has been promised to programs, which may be more than exists. */
  committed: number | null
  /** The ceiling on that promise — physical memory plus the page file. */
  commitLimit: number | null
  /** Driver pools, paged and non-paged together. Belongs to no process. */
  kernel: number | null
}

/** What this app costs, which in a terminal with twenty panes is a fair question. */
export interface AppFootprint {
  processes: number
  /** Percent of one core, summed across the app's processes. */
  cpu: number
  /** Resident bytes, summed. */
  memory: number
  /**
   * The same numbers, split by what each process is for.
   *
   * A total on its own cannot be acted on. An Electron app is five or six
   * processes doing entirely different jobs, and which one is holding the
   * memory decides what to do about it: the graphics process answers to the
   * "draw with the processor" setting, a renderer answers to scrollback, and
   * the main process answers to neither. Measured here, the graphics process
   * alone held a third of a gigabyte — a fact worth being able to see rather
   * than having to go and find with a process explorer.
   */
  parts: AppProcessGroup[]
}

/** One kind of process this app runs, and what all of them cost together. */
export interface AppProcessGroup {
  /** Electron's own name for the job: `browser`, `renderer`, `gpu`, `utility`. */
  type: string
  count: number
  /** Percent of one core, summed over the group. */
  cpu: number
  /** Resident bytes, summed over the group. */
  memory: number
}

export interface DiskStats {
  /** `C:` on Windows, a mount point elsewhere. */
  mount: string
  /** The volume's own name, when it has one. */
  label: string
  total: number
  free: number
}

/**
 * How hard a physical disk is being worked, as opposed to how full it is.
 *
 * A separate list from `DiskStats` because they are not the same things: that
 * one is volumes — `C:`, `/home` — and this one is the hardware underneath, and
 * on any machine with a partitioned disk or a spanned volume the two do not
 * line up. "Which of my drives is being hammered" cannot be answered per
 * volume, and that is the question this exists for.
 */
export interface DiskIoStats {
  /**
   * The counter's own name — `0 C:` on Windows, `nvme0n1` or `disk0` elsewhere.
   *
   * Ugly on Windows and kept that way, because it is the key the rates are
   * matched on between samples and a name that changes is a rate that resets.
   * `label` is the one to put on screen.
   */
  name: string
  /** The drive's product name, when the platform will connect the two. */
  label: string | null
  /** Bytes per second since the previous sample; null on the first. */
  readPerSec: number | null
  writePerSec: number | null
  /**
   * Percent of the interval the disk spent working, when the platform counts it.
   *
   * Worth more than the byte rates on a slow disk: a drive can be at 100% busy
   * while moving very little, which is exactly what a queue of small random
   * writes looks like and exactly when a machine feels stuck.
   */
  busyPercent: number | null
  readTotal: number
  writeTotal: number
}

/**
 * Whether a drive is in trouble, from whatever would say so without an
 * administrator.
 *
 * Deliberately coarse. The detailed figures — wear, reallocated sectors, hours
 * powered on, temperature — all live behind elevation on Windows and behind
 * root on Linux, and this app does not ask for either. What is left is still
 * the thing worth knowing: the storage stack's own verdict on each drive, which
 * on Windows is free and takes 64ms, and which turns from Healthy to Warning
 * before a disk dies rather than after.
 */
export interface DiskHealth {
  name: string
  /** The verdict, when there is one. `unknown` is a real and common answer. */
  status: 'ok' | 'warning' | 'bad' | 'unknown'
  kind: 'ssd' | 'hdd' | 'unknown'
  size: number | null
  /** Degrees Celsius, where a sensor source is running. */
  temperature: number | null
  /**
   * Percent of the drive's rated write life used up.
   *
   * The figure that says a solid-state drive is wearing out, and the one
   * Windows keeps behind an administrator. It arrives from a sensor source
   * instead — see `lhm.ts` — and is null without one.
   */
  wearPercent: number | null
  /** Hours the drive has been powered, which is the other half of its age. */
  powerOnHours: number | null
  /** Lifetime bytes, from an NVMe SMART log where one was readable. */
  bytesRead?: number | null
  bytesWritten?: number | null
  /** Percent of the spare blocks left. */
  sparePercent?: number | null
  /** Power lost without a clean shutdown. */
  unsafeShutdowns?: number | null
  /** Unrecovered data-integrity errors. Anything above zero is worth seeing. */
  mediaErrors?: number | null
  /**
   * What the sensor source calls this drive, when that is not what the storage
   * stack calls it.
   *
   * Only ever different when there is an enclosure in the way: Windows reports
   * the USB bridge — `ADATA ED600` — and the sensor source reports the disk
   * inside it, `Samsung SSD 870 QVO 8TB`. Both are true of different things, so
   * neither replaces the other and the panel shows both.
   */
  model?: string
}

/**
 * One temperature, from whatever could be read without a driver.
 *
 * Almost always empty on Windows and macOS, and that is the honest outcome
 * rather than a gap to be filled: see `SystemStats` for why. On Linux the
 * kernel publishes CPU and NVMe temperatures to any process that can read a
 * file, so there they simply work.
 */
export interface TemperatureStats {
  /** `Core (Tctl/Tdie)`, `Composite Temperature` — whatever the sensor calls itself. */
  name: string
  celsius: number
  /**
   * What is being measured, because what counts as hot is not the same for
   * each: a processor at 75 is working, a drive at 75 is throttling itself and
   * losing endurance, and memory sits somewhere between.
   */
  kind: 'cpu' | 'gpu' | 'disk' | 'memory' | 'other'
  /** The hardware it belongs to, so a drive's reading can find its row. */
  device?: string
}

export interface NetworkStats {
  name: string
  /**
   * The addresses this interface is answering on, IPv4 first because that is
   * the one you can read off the screen and type somewhere else. Empty for an
   * interface that carries traffic without holding an address of its own.
   *
   * Loopback and IPv6 link-local are left out. Both are always present and
   * neither is ever the answer to "what is this machine's address".
   */
  addresses: string[]
  /** Bytes per second since the previous sample; null on the first. */
  rxPerSec: number | null
  txPerSec: number | null
  /** Cumulative counters since boot, which is what the rates are derived from. */
  rxTotal: number
  txTotal: number
}

export interface GpuStats {
  name: string
  /** Percent busy, or null when the source does not report it. */
  load: number | null
  /** Degrees Celsius. The one temperature available without a driver. */
  temperature: number | null
  memoryUsed: number | null
  memoryTotal: number | null
  /** Watts. */
  power: number | null
}

export interface BatteryStats {
  /** 0-100. */
  percent: number
  /** True while on mains. Null when the platform would not say. */
  charging: boolean | null
  /** Seconds left on the current charge, when the OS estimates one. */
  secondsLeft: number | null
  /**
   * How much of its designed capacity the battery has lost to age.
   *
   * The one figure that says whether the battery itself is still any good, as
   * opposed to how full it happens to be. Windows does not report it — this
   * comes from a sensor source, and is null without one.
   */
  wearPercent: number | null
  /** Watts going in or out right now. Positive charging, negative discharging. */
  rateWatts: number | null
  /** Watt-hours left, and what the pack holds now and when it was new. */
  remainingWh: number | null
  fullWh: number | null
  designWh: number | null
  /**
   * Full charge cycles the pack has been through.
   *
   * The other half of `wearPercent`, and on a Mac the number Apple itself puts
   * in System Information. A pack can read as unworn and still be old; a cycle
   * count says which of the two you are looking at.
   */
  cycleCount: number | null
}

/**
 * How close the machine is to throttling itself, in the OS's own words.
 *
 * Not a temperature and deliberately not presented as one. macOS will not give
 * a program a number in degrees without a native helper, but it will say
 * whether it is *comfortable*, which is the question a temperature is usually
 * standing in for. `nominal` is fine, `serious` and `critical` mean the machine
 * is already slowing itself down. Null on every other platform, which has no
 * equivalent.
 */
export type ThermalPressure = 'nominal' | 'fair' | 'serious' | 'critical'

/**
 * Where the weather and air readings come from.
 *
 * `open-meteo` is the default because it needs no key and no signup, so the
 * blocks work as soon as they know where you are. `openweathermap` is there
 * because the Rainmeter skin uses it and somebody who already has a key should
 * not have to abandon it.
 */
export type WeatherProvider = 'open-meteo' | 'openweathermap'

export const WEATHER_PROVIDERS: readonly { id: WeatherProvider; label: string; needsKey: boolean }[] = [
  { id: 'open-meteo', label: 'Open-Meteo (no key needed)', needsKey: false },
  { id: 'openweathermap', label: 'OpenWeatherMap', needsKey: true },
]

/**
 * A place worth keeping, so the blocks can be pointed somewhere else and back.
 *
 * Home and wherever the people you work with are is the ordinary case, and it
 * was two rounds of retyping a coordinate pair before this existed.
 *
 * The name is the identity: saving a place already on the list under the same
 * name moves the pin rather than adding a second entry, because two lines
 * reading `Athens` differing in the fourth decimal is not a list anybody can
 * use. Coordinates stay strings — they are what was typed, and rounding
 * somebody's input on the way past is not this list's business.
 */
/**
 * A program a file can be handed to from the "Open with" menu, in the file
 * tree and the image gallery.
 *
 * Just a name and an executable: the file is passed as the one argument,
 * which is what GIMP, Krita, Inkscape and every other editor accept.
 */
export interface OpenWithApp {
  name: string
  program: string
}

export interface WeatherPlace {
  place: string
  lat: string
  lon: string
}

export interface Weather {
  /** The name you gave the place, or the provider's if it offers one. */
  place: string
  /** `clear sky`, `light rain` — the provider's own phrase. */
  description: string
  /** Degrees Celsius. */
  temperature: number | null
  feelsLike: number | null
  /** Percent. */
  humidity: number | null
  /** Hectopascals. */
  pressure: number | null
  /** Kilometres per hour, whichever provider answered. */
  windSpeed: number | null
  /** Degrees clockwise from north — where the wind is coming *from*. */
  windDegrees: number | null
}

/**
 * The air, in µg/m³ plus whatever index the provider computes.
 *
 * The index needs its scale carried with it, because the two providers use
 * different ones: Open-Meteo reports the European index, which runs from 0 to
 * past 100, and OpenWeatherMap reports 1 to 5. A bare number would be
 * unreadable and, worse, would look fine.
 */
export interface AirQuality {
  index: number | null
  scale: 'european' | 'owm'
  pm2_5: number | null
  pm10: number | null
  o3: number | null
  no2: number | null
  so2: number | null
  co: number | null
  nh3: number | null
}

/** What to ask, and of whom. */
/** One coin's price, and how it has moved. */
export interface CoinPrice {
  /** CoinGecko's id, which is what was asked for. */
  id: string
  /** The ticker, which is what goes on screen. */
  symbol: string
  price: number
  /** Percent over 24 hours, or null where the source did not say. */
  change24h: number | null
}

export interface CryptoReading {
  coins: CoinPrice[]
  /** The currency the prices are in, lower case as the API wants it. */
  currency: string
  at: number
  /** Why there is nothing, when there is nothing. */
  error?: string
}

export interface WeatherRequest {
  provider: WeatherProvider
  lat: number
  lon: number
  /** Only OpenWeatherMap needs one. Open-Meteo ignores it. */
  key?: string
  /** What to call the place, since a coordinate is not a name. */
  place?: string
}

export interface WeatherReading {
  weather: Weather | null
  air: AirQuality | null
  /** When this was fetched, so the block can say how old it is. */
  at: number
  /**
   * What went wrong, or `no-location` / `no-key` when nothing was asked at all.
   *
   * Those two are not failures and are not logged as such — they are the state
   * a block is in before it has been told where you are, and the block says
   * what to do about it rather than looking broken.
   */
  error: string | null
}

/** A process running under one of this app's panes. */
export interface ProcessInfo {
  pid: number
  parentPid: number
  name: string
  /** Full command line, capped. Empty when the OS would not hand it over. */
  commandLine: string
  /** TCP ports this process is listening on. */
  ports: number[]
  /** The pane whose shell it descends from. */
  paneId: string
  /** How deep below the pane's own shell, for indenting. */
  depth: number
}
