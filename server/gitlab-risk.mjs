import { createHash } from 'node:crypto'
import path from 'node:path'
import { git } from './git.mjs'

const SOURCE_EXTENSIONS = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.inc',
  '.s',
  '.S',
])
const TEST_PATH = /(^|\/)(?:tests?|specs?)(\/|$)|(?:^|[._/-])test(?:s)?(?:[._/-]|$)/i
const HEADER_PATH = /\.(?:h|hh|hpp|hxx|inc)$/i
const DOCUMENT_PATH = /(^|\/)(?:docs?|documentation)(\/|$)|\.(?:md|rst|txt|adoc)$/i
const BUILD_PATH =
  /(^|\/)(?:cmakelists\.txt|makefile|gnumakefile|kconfig|meson\.build|build\.gradle|sconstruct|sconscript)$|\.(?:mk|cmake|ninja|gradle)$/i
const LINKER_PATH = /\.(?:ld|lds|lld|sct|icf|scat|lds\.S)$|(^|\/)(?:linker|memory|sections)[^/]*$/i
const STARTUP_PATH = /(^|\/)(?:startup|boot|crt0|reset_handler|system_)[^/]*$/i
const GENERATED_PATH = /(^|\/)(?:generated|gen|autogen|vendor_generated)(\/|$)|\.(?:pb|pb-c|generated)\.[^/]+$/i
const HARDWARE_PATH =
  /(^|\/)(?:drivers?|hal|bsp|irq|isr|dma|adc|uart|spi|i2c|can|gpio|pwm|timer|flash|clock|nvic|exti)(?:\/|[._-])/i
const APPLICATION_PATH = /(^|\/)(?:app|application|main|services?|middleware)(?:\/|[._-])/i
const IGNORED_FUNCTIONS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'sizeof',
])
const GENERIC_SYMBOLS = new Set(['main', 'init', 'run', 'start', 'stop', 'read', 'write'])
const FIX_LIKE_SUBJECT =
  /(?:^|\b)(?:fix|bug|revert|hotfix|regression|race|overflow|underflow|null|crash|fault|deadlock)(?:\b|$)|修复|故障|异常|竞态|溢出|越界|死锁|回滚/i
const MAX_CONTEXT_FILES = 30
const MAX_REFERENCE_SYMBOLS = 6
const MAX_REFERENCES_PER_SYMBOL = 24
const MAX_FILE_REFERENCES = 80
const RISK_ANALYZER_VERSION = '2.3.0'
const REVIEW_DIMENSIONS = [
  {
    id: 'logic',
    label: '逻辑正确性',
    scope: '边界、溢出、空指针、状态机、重入、错误处理和恢复路径',
  },
  {
    id: 'concurrency',
    label: '中断与并发',
    scope: 'volatile、原子性、临界区、ISR 时长、优先级反转、共享数据竞态',
  },
  {
    id: 'hardware',
    label: '硬件契约',
    scope: '寄存器位域、时钟、DMA/Cache、对齐、引脚复用、芯片勘误和配置变体',
  },
  {
    id: 'time-resources',
    label: '时间与资源',
    scope: '最坏执行时间、抖动、CPU 占用、栈水位、RAM/Flash 增量和最坏负载',
  },
  {
    id: 'reliability',
    label: '可靠性场景',
    scope: '掉电、复位、看门狗、通信中断、升级中断、回滚和异常注入',
  },
]
const REVIEW_DIMENSION_BY_ID = new Map(
  REVIEW_DIMENSIONS.map((dimension, index) => [
    dimension.id,
    { ...dimension, rank: index },
  ]),
)
const SOURCE_PATHSPECS = [
  '*.c',
  '*.cc',
  '*.cpp',
  '*.cxx',
  '*.h',
  '*.hh',
  '*.hpp',
  '*.hxx',
  '*.inc',
  '*.s',
  '*.S',
]

const LINE_RULES = [
  {
    id: 'SG-GL-UNSAFE-STRING',
    title: '新增无边界字符串 API 调用',
    dimension: 'logic',
    severity: 'high',
    confidence: '规则命中',
    pattern: /\b(?:gets|strcpy|strcat|sprintf|vsprintf)\s*\(/,
    message: '新增行使用了不保证目标缓冲区边界或格式长度的字符串 API。',
    reviewQuestion: '确认目标缓冲区最大容量、输入最大长度，以及改用带长度边界实现是否更安全。',
  },
  {
    id: 'SG-GL-DYNAMIC-MEMORY',
    title: '新增动态内存操作',
    dimension: 'time-resources',
    severity: 'high',
    confidence: '规则命中',
    pattern: /\b(?:malloc|calloc|realloc|free)\s*\(/,
    message: '新增行引入动态内存分配或释放，需要核对失败路径、所有权和最大堆占用。',
    reviewQuestion: '确认分配失败、重复释放、生命周期、并发访问以及项目动态内存策略是否允许。',
  },
  {
    id: 'SG-GL-INTERRUPT-CONTEXT',
    title: '涉及中断或关中断上下文',
    dimension: 'concurrency',
    severity: 'high',
    confidence: '上下文命中',
    pattern:
      /\b(?:ISR|IRQHandler|taskENTER_CRITICAL|taskEXIT_CRITICAL|portENTER_CRITICAL|portEXIT_CRITICAL|disable_interrupts|enable_interrupts|__disable_irq|__enable_irq|EnterCriticalSection|LeaveCriticalSection)\b|_IRQHandler\s*\(/,
    message: '变更触达中断或临界区相关代码，错误可能表现为竞态、丢中断或关中断时间过长。',
    reviewQuestion: '核对共享状态交接、重入、内存屏障、ISR 执行时长以及关中断的最坏持续时间。',
  },
  {
    id: 'SG-GL-BOUNDARY-COPY',
    title: '新增内存或字符串复制调用',
    dimension: 'logic',
    severity: 'medium',
    confidence: '上下文命中',
    pattern: /\b(?:memcpy|memmove|memset|strncpy|strncat|snprintf|sscanf)\s*\(/,
    message: '新增行存在显式长度或格式化边界，需要证明长度来源、目标容量和整数换算始终安全。',
    reviewQuestion: '给出长度来源的上界，确认目标大小、乘法/类型转换不会溢出，并检查失败或截断路径。',
  },
  {
    id: 'SG-GL-REGISTER-ACCESS',
    title: '直接操作寄存器或硬件状态',
    dimension: 'hardware',
    severity: 'medium',
    confidence: '上下文命中',
    pattern:
      /(?:\b(?:READ_REG|WRITE_REG|SET_BIT|CLEAR_BIT|MODIFY_REG|__IO)\b|->\s*(?:CR1?|CR2|CR3|SR|DR|CCR|ARR|CNT|PSC|DIER|IER|IFCR|ISR)\b)/,
    message: '新增行直接读取或改写寄存器，需要对照手册确认顺序、保留位和并发访问。',
    reviewQuestion: '对照芯片手册核对读改写顺序、W1C/W1S 位语义、保留位、内存屏障以及中断并发。',
  },
  {
    id: 'SG-GL-POLLING-LOOP',
    title: '新增等待或轮询循环',
    dimension: 'time-resources',
    severity: 'medium',
    confidence: '上下文命中',
    pattern: /\b(?:while|for)\s*\(/,
    message: '新增行加入循环，若依赖硬件状态或外部事件，需要证明存在有界退出路径。',
    reviewQuestion: '确认所有退出条件、超时、取消路径和最坏执行时间，避免在 ISR 或无调度上下文中无限等待。',
  },
  {
    id: 'SG-GL-SHARED-VISIBILITY',
    title: '涉及共享可见性或原子性',
    dimension: 'concurrency',
    severity: 'medium',
    confidence: '上下文命中',
    pattern: /\b(?:volatile|_Atomic|atomic_(?:load|store|fetch|compare_exchange)|std::atomic)\b/,
    message: '新增行触及 volatile、原子对象或原子操作，需要核对共享对象、访问宽度、内存顺序和中断/任务上下文。',
    reviewQuestion: '确认共享关系、读写原子性和内存屏障；不要把 volatile 直接当作互斥或同步机制。',
  },
  {
    id: 'SG-GL-RELIABILITY-PATH',
    title: '涉及复位、看门狗或恢复路径',
    dimension: 'reliability',
    severity: 'medium',
    confidence: '上下文命中',
    pattern:
      /\b(?:watchdog|feed_dog|kick_dog|wdt|iwdg|wwdg|NVIC_SystemReset|system_reset|software_reset|reset_cause|reboot|rollback|bootloader|firmware_update|ota_update|power_down|power_loss|fault_handler|HardFault_Handler)\b/i,
    message: '新增行触及复位、看门狗、升级或恢复相关名称，需要核对异常时序和持久化状态。',
    reviewQuestion: '核对掉电、复位、看门狗、通信中断或升级中断时的状态一致性、重试边界、回滚路径和异常注入结果。',
  },
  {
    id: 'SG-GL-CONTROL-FLOW-EXIT',
    title: '新增提前退出或控制流跳转',
    dimension: 'logic',
    severity: 'medium',
    confidence: '上下文命中',
    pattern: /\b(?:return|goto|break|continue)\b/,
    message: '新增行加入提前返回、跳出或跳转，可能改变状态机、重入行为和失败恢复路径。',
    reviewQuestion: '确认所有退出路径都恢复状态、释放资源或锁，并检查调用方重入、错误码传播和恢复行为。',
  },
  {
    id: 'SG-GL-STACK-ALLOCATION',
    title: '新增栈上动态分配',
    dimension: 'time-resources',
    severity: 'high',
    confidence: '规则命中',
    pattern: /\b(?:alloca|__builtin_alloca)\s*\(/,
    message: '新增行使用栈上动态分配，输入长度或调用深度可能突破任务栈边界。',
    reviewQuestion: '给出长度上界、最坏调用深度和任务栈水位，确认不会在 ISR、递归或深调用链中耗尽栈。',
  },
  {
    id: 'SG-GL-BLOCKING-WAIT',
    title: '新增阻塞等待或延时',
    dimension: 'time-resources',
    severity: 'medium',
    confidence: '上下文命中',
    pattern:
      /\b(?:HAL_Delay|osDelay|vTaskDelay|vTaskDelayUntil|xTaskDelay|sleep|usleep|sleep_ms|delay_ms|udelay|mdelay|DelayMs)\s*\(/,
    message: '新增行加入阻塞等待或固定延时，需要核对 CPU 占用、最坏响应时间、抖动和调度上下文。',
    reviewQuestion: '确认调用是否可能位于 ISR、临界区或高优先级任务，并证明最坏阻塞时间不影响截止期和看门狗。',
  },
  {
    id: 'SG-GL-HARDWARE-CONTRACT',
    title: '涉及 DMA、Cache、时钟、引脚或对齐配置',
    dimension: 'hardware',
    severity: 'medium',
    confidence: '上下文命中',
    pattern:
      /\b(?:DMA(?:1|2|3)?|DMAMUX\d*|SCB_(?:Clean|Invalidate|CleanInvalidate)DCache|__DSB|__DMB|__ISB|GPIO[A-Z]?|GPIO_PIN_\d+|HAL_GPIO_Init|PINMUX|PinMux|AFIO|RCC|PLL|SYSCLK|HSI|HSE)\b|__attribute__\s*\(\(\s*(?:packed|aligned)|#\s*pragma\s+pack\b/,
    message: '新增行触及 DMA、Cache、时钟、引脚复用或内存布局，软件行为依赖具体芯片和配置变体。',
    reviewQuestion: '对照芯片手册核对 DMA/Cache 一致性、地址对齐、时钟与引脚复用、保留位、勘误和所有配置变体。',
  },
  {
    id: 'SG-GL-CONDITIONAL-VARIANT',
    title: '新增条件编译分支',
    dimension: 'hardware',
    severity: 'medium',
    confidence: '上下文命中',
    pattern: /^\s*#\s*(?:if|ifdef|ifndef|elif|else|endif)\b/,
    message: '新增行改变条件编译边界，不同芯片、板级或产品配置可能进入不同代码路径。',
    reviewQuestion: '核对所有受支持配置变体的宏组合、默认分支和构建矩阵，避免某一配置缺少初始化或错误处理。',
  },
  {
    id: 'SG-GL-SYNCHRONIZATION',
    title: '涉及锁、信号量或任务队列',
    dimension: 'concurrency',
    severity: 'medium',
    confidence: '上下文命中',
    pattern:
      /\b(?:xSemaphoreTake|xSemaphoreGive|xQueueSend|xQueueReceive|xQueueSendFromISR|xQueueReceiveFromISR|osMutexAcquire|osMutexRelease|pthread_mutex_lock|pthread_mutex_unlock|spin_lock(?:_\w+)?|spin_unlock(?:_\w+)?|mutex_lock|mutex_unlock)\b/,
    message: '新增行改变任务同步、队列或锁的获取/释放，可能导致阻塞、优先级反转或状态不一致。',
    reviewQuestion: '核对获取/释放在所有退出路径成对，ISR 使用对应安全 API，并分析阻塞时长、优先级反转和队列满/空行为。',
  },
  {
    id: 'SG-GL-COMM-PERSISTENCE',
    title: '涉及通信或持久化恢复路径',
    dimension: 'reliability',
    severity: 'medium',
    confidence: '上下文命中',
    pattern:
      /\b(?:HAL_CAN(?:_\w+)?|FDCAN(?:_\w+)?|CAN\d+|CAN_(?:Send|Receive|Rx|Tx|Transmit|Start|Stop)|HAL_UART(?:_\w+)?|UART\d*|USART\d*|SPI\d*|I2C\d*|HAL_FLASH(?:_\w+)?|FLASH_(?:Erase|Program)|EEPROM|NVRAM|NVM|boot_slot|active_slot)\b/,
    message: '新增行触及通信或非易失存储，异常时序可能造成半包、超时、部分写入或启动状态不一致。',
    reviewQuestion: '核对通信中断、超时重试、部分写入、掉电和升级中断场景，以及持久化数据的校验、恢复和回滚路径。',
  },
]

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function normalizeToken(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

export function normalizeRepositoryPath(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  let candidate = raw.replace(/\\/g, '/')
  const scp = /^[^@\s]+@[^:\s]+:(.+)$/.exec(candidate)
  if (scp) {
    candidate = scp[1]
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      candidate = decodeURIComponent(new URL(candidate).pathname)
    } catch {
      candidate = candidate.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/?/i, '')
    }
  }
  candidate = normalizeToken(candidate)
  const segments = candidate.split('/').filter(Boolean)
  if (segments.length <= 2) return segments.join('/')
  return segments.slice(-3).join('/')
}

function normalizedProjectName(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[\s_.-]+/g, '')
}

export function scoreProjectSuggestion({ mrProjectPath, mrText, project, remoteUrl }) {
  const reasons = []
  let score = 0
  const mrPath = normalizeRepositoryPath(mrProjectPath)
  const mrBase = mrPath.split('/').at(-1) || ''
  const remotePath = normalizeRepositoryPath(remoteUrl)
  const remoteBase = remotePath.split('/').at(-1) || ''
  if (remotePath && mrPath && remotePath === mrPath) {
    score += 100
    reasons.push('项目 origin 与 MR 项目路径一致')
  } else if (remoteBase && mrBase && remoteBase === mrBase) {
    score += 75
    reasons.push('仓库名与 MR 项目名一致')
  }
  const projectName = normalizedProjectName(project.name)
  const searchableMr = normalizeToken(`${mrProjectPath} ${mrText}`).replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
  if (projectName.length >= 3 && searchableMr.includes(projectName)) {
    score += 55
    reasons.push('项目名称出现在 MR 项目、标题或描述中')
  }
  return { score: Math.min(score, 100), reasons: Array.from(new Set(reasons)) }
}

export function mappingHash(projects) {
  const snapshot = [...projects]
    .map((project) => ({
      id: Number(project.id),
      location: path.resolve(String(project.location || '')),
      primary: Boolean(project.is_primary ?? project.isPrimary),
      order: Number(project.sort_order ?? project.sortOrder ?? project.id),
      revision: String(project.revision || ''),
    }))
    .sort((left, right) => left.order - right.order || left.id - right.id)
  return hash(JSON.stringify(snapshot))
}

export function effectiveRiskSettings(projects) {
  return {
    allowDynamicMemory:
      projects.length > 0 &&
      projects.every((project) => {
        try {
          return Boolean(JSON.parse(project.settings_json || '{}').allowDynamicMemory)
        } catch {
          return false
        }
      }),
  }
}

export function riskAnalyzerVersion() {
  const ruleFingerprint = hash(
    JSON.stringify({
      version: RISK_ANALYZER_VERSION,
      limits: {
        contextFiles: MAX_CONTEXT_FILES,
        referenceSymbols: MAX_REFERENCE_SYMBOLS,
        referencesPerSymbol: MAX_REFERENCES_PER_SYMBOL,
        fileReferences: MAX_FILE_REFERENCES,
      },
      rules: LINE_RULES.map((rule) => ({
        id: rule.id,
        title: rule.title,
        dimension: rule.dimension,
        severity: rule.severity,
        pattern: rule.pattern.source,
        flags: rule.pattern.flags,
      })),
      dimensions: REVIEW_DIMENSIONS.map((dimension) => ({
        id: dimension.id,
        label: dimension.label,
        scope: dimension.scope,
      })),
      categories: [
        TEST_PATH.source,
        HEADER_PATH.source,
        DOCUMENT_PATH.source,
        BUILD_PATH.source,
        LINKER_PATH.source,
        STARTUP_PATH.source,
        GENERATED_PATH.source,
        HARDWARE_PATH.source,
        APPLICATION_PATH.source,
      ],
    }),
  ).slice(0, 20)
  return `${RISK_ANALYZER_VERSION}:${ruleFingerprint}`
}

export function riskDiffFingerprint(mr) {
  const files = [...(mr.diff?.files || [])]
    .map((file) => ({
      path: file.path || file.newPath || file.oldPath || '',
      oldPath: file.oldPath || '',
      status: file.status || '',
      binary: Boolean(file.binary),
      generated: Boolean(file.generatedFile),
      additions: Number(file.additions || 0),
      deletions: Number(file.deletions || 0),
      raw:
        file.rawDiff ??
        file.diff ??
        JSON.stringify(
          (file.hunks || []).map((hunk) => ({
            oldStart: hunk.oldStart,
            newStart: hunk.newStart,
            lines: (hunk.lines || []).map((line) => [line.kind, line.old, line.new, line.code]),
          })),
        ),
    }))
    .sort(
      (left, right) =>
        left.path.localeCompare(right.path) ||
        left.oldPath.localeCompare(right.oldPath) ||
        left.status.localeCompare(right.status),
    )
  return hash(
    JSON.stringify({
      baseCommit: mr.baseCommit ?? mr.diff?.baseCommit ?? null,
      sourceCommit: mr.sourceCommit ?? mr.diff?.sourceCommit ?? mr.headSha ?? mr.sha ?? '',
      baseSha: mr.baseSha || mr.mergeBaseSha || null,
      startSha: mr.startSha || null,
      mergeBaseSha: mr.mergeBaseSha || mr.baseSha || null,
      targetBranch: mr.targetBranch || '',
      files,
    }),
  )
}

export async function inspectRiskRepositories(mr, projects) {
  const sourceSha = mr.headSha || mr.sha || ''
  const repositories = []
  for (const project of projects) {
    const primary = Boolean(project.is_primary)
    const configuredRevision = String(
      project.revision || (primary ? sourceSha : ''),
    ).trim()
    const repository = {
      id: Number(project.id),
      name: project.name,
      location: project.location,
      primary,
      revision: configuredRevision,
      readable: false,
      commitPresent: false,
      message: '',
      headSha: configuredRevision,
    }
    const readable = await git(project.location, ['rev-parse', '--git-dir'])
    repository.readable = readable.code === 0
    if (!repository.readable) {
      repository.message = `本地仓库不可用：${(readable.stderr || readable.stdout || '').trim()}`
      repositories.push(repository)
      continue
    }
    if (!configuredRevision) {
      repository.message = '关联仓库未指定修订，不用于跨仓候选检索'
      repositories.push(repository)
      continue
    }
    const resolved = await git(project.location, [
      'rev-parse',
      '--verify',
      `${configuredRevision}^{commit}`,
    ])
    repository.commitPresent = resolved.code === 0
    if (repository.commitPresent) {
      repository.headSha = resolved.stdout.trim()
    }
    repository.message = repository.commitPresent
      ? '已绑定本地仓库提交，可读取只读上下文'
      : primary
        ? '本地仓库缺少 MR 当前提交，仅完成 Diff 规则分析'
        : `本地仓库无法解析已确认修订 ${configuredRevision}`
    repositories.push(repository)
  }
  return repositories
}

export function riskDatabaseInput({ mr, projects }) {
  return {
    sourceCommit: mr.headSha || mr.sha || '',
    baseSha: mr.baseSha || mr.mergeBaseSha || null,
    startSha: mr.startSha || null,
    mergeBaseSha: mr.mergeBaseSha || mr.baseSha || null,
    targetBranch: mr.targetBranch || '',
    diffHash: riskDiffFingerprint(mr),
    mappingHash: mappingHash(projects),
    effectiveSettings: effectiveRiskSettings(projects),
    analyzerVersion: riskAnalyzerVersion(),
  }
}

export function riskSubjectInput({ mr, projects, repositories }) {
  return {
    ...riskDatabaseInput({ mr, projects }),
    repositories: repositories.map((repository) => ({
      id: repository.id,
      revision: repository.revision,
      resolvedRevision: repository.headSha,
      readable: repository.readable,
      commitPresent: repository.commitPresent,
    })),
  }
}

export function riskSubjectHash(input) {
  return hash(JSON.stringify(input))
}

export function classifyFile(filePath, generated = false) {
  const normalized = String(filePath || '').replace(/\\/g, '/')
  const extension = path.extname(normalized)
  if (TEST_PATH.test(normalized)) return { key: 'test', label: '测试代码' }
  if (LINKER_PATH.test(normalized)) return { key: 'linker', label: '链接/内存布局配置' }
  if (STARTUP_PATH.test(normalized)) return { key: 'startup', label: '启动代码' }
  if (BUILD_PATH.test(normalized)) return { key: 'build', label: '构建配置' }
  if (generated || GENERATED_PATH.test(normalized)) return { key: 'generated', label: '生成代码' }
  if (DOCUMENT_PATH.test(normalized)) return { key: 'docs', label: '文档' }
  if (HARDWARE_PATH.test(normalized)) return { key: 'hardware', label: '硬件/驱动' }
  if (APPLICATION_PATH.test(normalized)) return { key: 'application', label: '应用/服务' }
  if (SOURCE_EXTENSIONS.has(extension)) return { key: 'source', label: '源代码' }
  return { key: 'other', label: '其他' }
}

function sanitizeCodeLine(line, state) {
  let output = ''
  let quote = null
  for (let index = 0; index < line.length; index += 1) {
    const current = line[index]
    const next = line[index + 1]
    if (state.blockComment) {
      if (current === '*' && next === '/') {
        state.blockComment = false
        index += 1
      }
      continue
    }
    if (quote) {
      if (current === '\\') {
        index += 1
        continue
      }
      if (current === quote) quote = null
      continue
    }
    if (current === '/' && next === '*') {
      state.blockComment = true
      index += 1
      continue
    }
    if (current === '/' && next === '/') break
    if (current === '"' || current === "'") {
      quote = current
      output += ' '
      continue
    }
    output += current
  }
  return output
}

function functionNameFromHeader(header) {
  const withoutAttributes = header.replace(/\[\[[^\]]+\]\]/g, ' ')
  const matches = Array.from(withoutAttributes.matchAll(/([A-Za-z_]\w*)\s*\(/g))
  if (matches.length === 0) return ''
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const name = matches[index][1]
    if (!IGNORED_FUNCTIONS.has(name)) return name
  }
  return ''
}

function extractFunctionRanges(source) {
  const lines = String(source || '').split(/\r?\n/)
  const state = { blockComment: false }
  const functions = []
  let depth = 0
  let header = ''
  let headerStart = -1
  let active = null
  for (let index = 0; index < lines.length; index += 1) {
    const sanitized = sanitizeCodeLine(lines[index], state)
    if (active) {
      depth += Array.from(sanitized).filter((char) => char === '{').length
      depth -= Array.from(sanitized).filter((char) => char === '}').length
      if (depth <= 0) {
        active.endLine = index + 1
        functions.push(active)
        active = null
        depth = 0
      }
      continue
    }
    if (depth !== 0) continue
    const trimmed = sanitized.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (headerStart < 0) {
      const openAt = sanitized.indexOf('{')
      const beforeBrace = openAt >= 0 ? sanitized.slice(0, openAt) : sanitized
      if (!beforeBrace.includes('(')) continue
      headerStart = index
      header = beforeBrace
    } else {
      header += ` ${trimmed}`
    }
    const semicolon = sanitized.indexOf(';')
    const openAt = sanitized.indexOf('{')
    if (semicolon >= 0 && (openAt < 0 || semicolon < openAt)) {
      header = ''
      headerStart = -1
      continue
    }
    if (openAt < 0) continue
    const name = functionNameFromHeader(header)
    if (!name) {
      header = ''
      headerStart = -1
      continue
    }
    const segment = sanitized.slice(openAt)
    depth = Array.from(segment).filter((char) => char === '{').length
    depth -= Array.from(segment).filter((char) => char === '}').length
    active = {
      name,
      startLine: headerStart + 1,
      endLine: depth <= 0 ? index + 1 : null,
    }
    header = ''
    headerStart = -1
    if (depth <= 0) {
      functions.push(active)
      active = null
      depth = 0
    }
  }
  if (active) active.endLine = lines.length
  if (active) functions.push(active)
  return functions.filter((item) => item.name && item.endLine)
}

function changedLines(file) {
  const added = []
  const removed = []
  for (const hunk of file.hunks || []) {
    for (const line of hunk.lines || []) {
      if (line.kind === 'add' && line.new !== null) {
        added.push({ line: line.new, code: line.code || '' })
      } else if (line.kind === 'del' && line.old !== null) {
        removed.push({ line: line.old, code: line.code || '' })
      }
    }
  }
  return { added, removed }
}

function declaredSymbols(lines) {
  const symbols = []
  for (const item of lines) {
    const code = item.code || ''
    const define = /^\s*#\s*define\s+([A-Za-z_]\w*)/.exec(code)
    if (define) {
      symbols.push({ name: define[1], kind: '宏', line: item.line })
      continue
    }
    const type = /\b(?:struct|enum|union|class)\s+([A-Za-z_]\w*)/.exec(code)
    if (type) symbols.push({ name: type[1], kind: '类型', line: item.line })
    for (const match of code.matchAll(/\b([A-Z][A-Z0-9_]{3,})\b/g)) {
      if (!['NULL', 'TRUE', 'FALSE'].includes(match[1])) {
        symbols.push({ name: match[1], kind: '常量', line: item.line })
      }
    }
  }
  return Array.from(
    new Map(symbols.map((item) => [`${item.name}:${item.kind}`, item])).values(),
  ).slice(0, 16)
}

function touchedCalls(lines) {
  const control = new Set([
    'if',
    'for',
    'while',
    'switch',
    'return',
    'sizeof',
    'defined',
    'assert',
  ])
  const calls = []
  for (const item of lines) {
    for (const match of String(item.code || '').matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
      const name = match[1]
      if (!control.has(name) && !/^(?:uint|int|char|void|long|short)/.test(name)) {
        calls.push(name)
      }
    }
  }
  return Array.from(new Set(calls)).slice(0, 16)
}

function reviewDimension(dimensionId) {
  const dimension = REVIEW_DIMENSION_BY_ID.get(dimensionId)
  if (!dimension) throw new Error(`未知评审维度：${dimensionId}`)
  return dimension
}

function findingTemplate(file, rule, line, message = rule.message, question = rule.reviewQuestion) {
  const dimension = reviewDimension(rule.dimension)
  return {
    fingerprint: hash(`${rule.id}|${file.path}|${line}|${rule.title}`),
    ruleId: rule.id,
    title: rule.title,
    category: dimension.label,
    dimension: dimension.id,
    dimensionLabel: dimension.label,
    severity: rule.severity,
    confidence: rule.confidence,
    message,
    reviewQuestion: question,
    filePath: file.path,
    line,
    side: 'new',
    source: rule.source || 'diff-rule',
  }
}

function stabilizeFindingFingerprints(findings) {
  const ordered = [...findings].sort(
    (left, right) =>
      left.filePath.localeCompare(right.filePath) ||
      left.line - right.line ||
      left.ruleId.localeCompare(right.ruleId) ||
      left.title.localeCompare(right.title) ||
      left.message.localeCompare(right.message),
  )
  const occurrences = new Map()
  for (const finding of ordered) {
    const key = `${finding.ruleId}|${finding.filePath}|${finding.title}|${finding.message}`
    const occurrence = occurrences.get(key) || 0
    occurrences.set(key, occurrence + 1)
    finding.fingerprint = hash(
      `${finding.ruleId}|${finding.filePath}|${finding.title}|${occurrence}`,
    )
  }
}

function lineFindings(file, added, options) {
  const findings = []
  for (const item of added) {
    for (const rule of LINE_RULES) {
      if (!rule.pattern.test(item.code)) continue
      if (rule.id === 'SG-GL-DYNAMIC-MEMORY' && options.allowDynamicMemory) {
        findings.push(
          findingTemplate(
            file,
            {
              ...rule,
              severity: 'medium',
              title: '新增动态内存操作（项目策略允许）',
            },
            item.line,
            '项目策略允许动态内存，但新增分配、释放或所有权变化仍需确认失败路径与资源预算。',
          ),
        )
      } else {
        findings.push(findingTemplate(file, rule, item.line))
      }
    }
  }
  return findings
}

function fileRuleFindings(file, category, added, removed) {
  const findings = []
  const firstLine = added[0]?.line ?? removed[0]?.line ?? 1
  if (category.key === 'linker' || category.key === 'startup') {
    findings.push(
      findingTemplate(
        file,
        {
          id: 'SG-GL-BOOT-LAYOUT-CHANGE',
          title: category.key === 'linker' ? '修改链接或内存布局配置' : '修改启动代码',
          dimension: category.key === 'linker' ? 'time-resources' : 'reliability',
          severity: 'high',
          confidence: '文件类型命中',
          message: '启动或链接配置会影响地址布局、初始化顺序和所有后续硬件访问。',
          reviewQuestion: '核对向量表、段地址、栈/堆边界、初始化顺序以及与 Bootloader 和升级布局的一致性。',
          source: 'file-context',
        },
        firstLine,
      ),
    )
  } else if (category.key === 'build') {
    findings.push(
      findingTemplate(
        file,
        {
          id: 'SG-GL-BUILD-CONFIG-CHANGE',
          title: '修改构建配置',
          dimension: 'hardware',
          severity: 'medium',
          confidence: '文件类型命中',
          message: '构建配置变化可能改变宏、优化、链接输入或目标工具链。',
          reviewQuestion: '确认目标平台、宏组合、编译器内存模型和优化选项不会改变时间、资源或硬件配置变体的行为。',
          source: 'file-context',
        },
        firstLine,
      ),
    )
  }
  return findings
}

function severityRank(value) {
  return value === 'high' ? 0 : value === 'medium' ? 1 : 2
}

function contextRank(file) {
  const key = classifyFile(file.path || file.newPath || file.oldPath, Boolean(file.generatedFile)).key
  return key === 'test' || key === 'docs' ? 1 : 0
}

async function readFileAtRevision(repository, revision, filePath) {
  if (!repository.commitPresent || !revision || !filePath) return null
  const result = await git(repository.location, ['show', `${revision}:${filePath}`], 20_000)
  if (result.code !== 0 || result.overflow || result.stdout.length > 1_500_000) return null
  return result.stdout
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseGrepReference(raw, symbol, repository) {
  const first = raw.indexOf(':')
  const second = first < 0 ? -1 : raw.indexOf(':', first + 1)
  const third = second < 0 ? -1 : raw.indexOf(':', second + 1)
  if (third < 0) return null
  const filePath = raw.slice(first + 1, second).replace(/\\/g, '/')
  const line = Number(raw.slice(second + 1, third))
  if (!Number.isInteger(line)) return null
  const snippet = raw.slice(third + 1).trim().slice(0, 240)
  const callPattern = new RegExp(`\\b${escapeRegExp(symbol)}\\s*\\(`)
  const kind = HEADER_PATH.test(filePath)
    ? 'header'
    : callPattern.test(snippet)
      ? 'call'
      : 'reference'
  return {
    symbol,
    repositoryId: repository.id,
    repositoryName: repository.name,
    filePath,
    line,
    kind,
    snippet,
  }
}

function grepFailureMessage(result) {
  if (result.timedOut) return 'Git 引用检索超时'
  if (result.overflow) return 'Git 引用检索输出超过上限'
  return (result.stderr || result.stdout || `git grep 退出码 ${result.code}`).trim().slice(0, 300)
}

async function grepReferences(repository, revision, symbol) {
  const result = await git(
    repository.location,
    ['grep', '-n', '-w', '-F', '-e', symbol, revision, '--', ...SOURCE_PATHSPECS],
    20_000,
  )
  if (result.code !== 0 && result.code !== 1) {
    return { items: [], complete: false, error: grepFailureMessage(result) }
  }
  const references = []
  for (const raw of result.stdout.split(/\r?\n/)) {
    if (!raw) continue
    const reference = parseGrepReference(raw, symbol, repository)
    if (reference && !TEST_PATH.test(reference.filePath)) references.push(reference)
    if (references.length >= MAX_REFERENCES_PER_SYMBOL) break
  }
  return {
    items: references,
    complete: !result.overflow && !result.timedOut,
    error: result.overflow ? grepFailureMessage(result) : '',
  }
}

async function collectReferences(repositories, contextRepository, symbols, ownerPath) {
  const output = []
  const seen = new Set()
  const warnings = []
  const addReference = (reference) => {
    if (
      reference.filePath === ownerPath &&
      reference.repositoryId === contextRepository.id
    ) {
      return
    }
    const relation =
      reference.repositoryId === contextRepository.id
        ? 'same-repository'
        : 'cross-repository-name-match'
    const key = `${reference.repositoryId}:${reference.filePath}:${reference.line}:${reference.symbol}`
    if (seen.has(key)) return
    seen.add(key)
    output.push({ ...reference, relation })
  }
  for (const symbol of symbols.slice(0, MAX_REFERENCE_SYMBOLS)) {
    for (const repository of repositories.filter((item) => item.commitPresent)) {
      const scan = await grepReferences(repository, repository.headSha, symbol.name)
      if (!scan.complete) warnings.push(`${repository.name}：${scan.error}`)
      for (const reference of scan.items) {
        addReference({ ...reference, symbolKind: symbol.kind })
        if (output.length >= MAX_FILE_REFERENCES) break
      }
      if (output.length >= MAX_FILE_REFERENCES) break
    }
    if (output.length >= MAX_FILE_REFERENCES) break
  }
  return {
    items: output.slice(0, MAX_FILE_REFERENCES),
    warnings: Array.from(new Set(warnings)),
    complete: warnings.length === 0,
  }
}

async function collectChurn(repository, revision, filePath) {
  if (!repository.commitPresent) return null
  const result = await git(
    repository.location,
    ['log', '-n', '40', '--format=%cI%x09%s', revision, '--', filePath],
    20_000,
  )
  if (result.code !== 0) return null
  const commits = result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf('\t')
      return separator > 0
        ? { date: line.slice(0, separator), subject: line.slice(separator + 1) }
        : { date: '', subject: line }
    })
  return {
    repositoryId: repository.id,
    repositoryName: repository.name,
    commits: commits.length,
    fixLikeCommits: commits.filter((item) => FIX_LIKE_SUBJECT.test(item.subject)).length,
    latestCommitAt: commits[0]?.date || null,
    recentSubjects: commits.slice(0, 5).map((item) => item.subject.slice(0, 160)),
  }
}

function uniqueSymbols(functions, symbols) {
  const combined = [
    ...functions.map((item) => ({ name: item.name, kind: '函数' })),
    ...symbols,
  ]
  const output = []
  const seen = new Set()
  for (const symbol of combined) {
    if (!symbol.name || GENERIC_SYMBOLS.has(symbol.name.toLowerCase())) continue
    const key = `${symbol.kind}:${symbol.name}`
    if (seen.has(key)) continue
    seen.add(key)
    output.push(symbol)
  }
  return output
}

function summarizeReviewDimensions(findings) {
  return REVIEW_DIMENSIONS.map((dimension) => {
    const items = findings.filter((finding) => finding.dimension === dimension.id)
    const highFindings = items.filter((item) => item.severity === 'high').length
    const mediumFindings = items.filter((item) => item.severity === 'medium').length
    const infoFindings = items.filter((item) => item.severity === 'info').length
    return {
      ...dimension,
      status: highFindings
        ? 'high'
        : mediumFindings
          ? 'medium'
          : infoFindings
            ? 'info'
            : 'none',
      findingCount: items.length,
      highFindings,
      mediumFindings,
      infoFindings,
    }
  })
}

export async function analyzeGitlabRisk({ mr, projects, repositories: inspectedRepositories }) {
  const repositories = inspectedRepositories || (await inspectRiskRepositories(mr, projects))
  const { allowDynamicMemory } = effectiveRiskSettings(projects)
  const files = [...(mr.diff?.files || [])].sort((left, right) => contextRank(left) - contextRank(right))
  const dossierFiles = []
  let contextAttemptCount = 0
  let contextSuccessCount = 0

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex]
    const filePath = file.path || file.newPath || file.oldPath || ''
    const category = classifyFile(filePath, Boolean(file.generatedFile))
    const changed = changedLines(file)
    const findings = [
      ...lineFindings(file, changed.added, { allowDynamicMemory }),
      ...fileRuleFindings(file, category, changed.added, changed.removed),
    ]
    stabilizeFindingFingerprints(findings)
    let functions = []
    let contextRepository = null
    let contextError = ''
    const sourceLike = ['hardware', 'application', 'source'].includes(category.key)
    const shouldReadContext =
      sourceLike &&
      contextAttemptCount < MAX_CONTEXT_FILES &&
      (changed.added.length > 0 || changed.removed.length > 0)
    if (shouldReadContext) {
      contextAttemptCount += 1
      for (const repository of repositories) {
        const source = await readFileAtRevision(repository, repository.headSha, filePath)
        if (source !== null) {
          contextRepository = repository
          contextSuccessCount += 1
          const ranges = extractFunctionRanges(source)
          const lines = changed.added.length > 0 ? changed.added : changed.removed
          const touched = ranges.filter((range) =>
            lines.some((item) => item.line >= range.startLine && item.line <= range.endLine),
          )
          functions.push(...touched.map((range) => ({ ...range, repositoryId: repository.id })))
          break
        }
        if (changed.added.length === 0 && mr.startSha && file.oldPath) {
          const oldSource = await readFileAtRevision(repository, mr.startSha, file.oldPath)
          if (oldSource === null) continue
          contextRepository = repository
          contextSuccessCount += 1
          const oldRanges = extractFunctionRanges(oldSource)
          functions.push(
            ...oldRanges
              .filter((range) =>
                changed.removed.some(
                  (item) => item.line >= range.startLine && item.line <= range.endLine,
                ),
              )
              .map((range) => ({ ...range, repositoryId: repository.id })),
          )
          break
        }
      }
      if (!contextRepository && repositories.some((item) => item.readable)) {
        contextError = '已确认的本地仓库均未找到该文件当前版本，函数上下文缺失。'
      }
    } else if (sourceLike && contextAttemptCount >= MAX_CONTEXT_FILES) {
      contextError = '该文件超过单次上下文分析上限，仅执行 Diff 规则分析。'
    }
    functions = Array.from(
      new Map(
        functions.map((item) => [
          `${item.repositoryId}:${item.name}:${item.startLine}`,
          item,
        ]),
      ).values(),
    )
    const symbols = declaredSymbols([...changed.added, ...changed.removed])
    const symbolsForReferences = uniqueSymbols(functions, symbols)
    const referenceScan =
      shouldReadContext && contextRepository
        ? await collectReferences(
            repositories,
            contextRepository,
            symbolsForReferences,
            filePath,
          )
        : {
            items: [],
            warnings: [],
            complete: true,
          }
    const references = referenceScan.items
    if (referenceScan.warnings.length > 0) {
      contextError = [contextError, `引用检索不完整：${referenceScan.warnings.join('；')}`]
        .filter(Boolean)
        .join('；')
    }
    const churn = contextRepository
      ? await collectChurn(
          contextRepository,
          contextRepository.headSha,
          file.status === 'deleted' ? file.oldPath || filePath : filePath,
        )
      : null
    const sortedFindings = findings.sort(
      (left, right) =>
        severityRank(left.severity) - severityRank(right.severity) ||
        reviewDimension(left.dimension).rank - reviewDimension(right.dimension).rank ||
        left.filePath.localeCompare(right.filePath) ||
        left.line - right.line,
    )
    const riskLevel = sortedFindings.some((item) => item.severity === 'high')
      ? 'high'
      : sortedFindings.some((item) => item.severity === 'medium')
        ? 'medium'
        : 'low'
    const referenceSummary = {
      total: references.length,
      files: new Set(
        references
          .filter((item) => item.relation === 'same-repository')
          .map((item) => item.filePath),
      ).size,
      candidates: new Set(
        references
          .filter((item) => item.relation === 'cross-repository-name-match')
          .map((item) => `${item.repositoryId}:${item.filePath}`),
      ).size,
      calls: references.filter(
        (item) => item.relation === 'same-repository' && item.kind === 'call',
      ).length,
      headers: references.filter(
        (item) => item.relation === 'same-repository' && item.kind === 'header',
      ).length,
    }
    dossierFiles.push({
      path: filePath,
      oldPath: file.oldPath || filePath,
      status: file.status,
      category: category.label,
      categoryKey: category.key,
      riskLevel,
      additions: file.additions,
      deletions: file.deletions,
      contextRepository: contextRepository
        ? { id: contextRepository.id, name: contextRepository.name }
        : null,
      contextError,
      changedFunctions: functions.map((item) => ({
        name: item.name,
        startLine: item.startLine,
        endLine: item.endLine,
      })),
      changedSymbols: symbols,
      touchedCalls: touchedCalls(changed.added),
      references,
      referenceSummary,
      referenceScanComplete: referenceScan.complete,
      churn,
      findings: sortedFindings,
    })
  }

  const allFindings = dossierFiles.flatMap((file) => file.findings)
  const riskRank = { high: 0, medium: 1, low: 2 }
  dossierFiles.sort(
    (left, right) =>
      riskRank[left.riskLevel] - riskRank[right.riskLevel] ||
      right.additions + right.deletions - (left.additions + left.deletions) ||
      left.path.localeCompare(right.path),
  )
  const topFindings = [...allFindings]
    .sort(
      (left, right) =>
        severityRank(left.severity) - severityRank(right.severity) ||
        reviewDimension(left.dimension).rank - reviewDimension(right.dimension).rank ||
        left.filePath.localeCompare(right.filePath) ||
        left.line - right.line,
    )
    .slice(0, 12)
  const summary = {
    analyzedFiles: dossierFiles.length,
    contextFiles: contextSuccessCount,
    contextAttempts: contextAttemptCount,
    highRiskFiles: dossierFiles.filter((file) => file.riskLevel === 'high').length,
    mediumRiskFiles: dossierFiles.filter((file) => file.riskLevel === 'medium').length,
    lowRiskFiles: dossierFiles.filter((file) => file.riskLevel === 'low').length,
    highFindings: allFindings.filter((item) => item.severity === 'high').length,
    mediumFindings: allFindings.filter((item) => item.severity === 'medium').length,
    infoFindings: allFindings.filter((item) => item.severity === 'info').length,
    changedFunctions: new Set(
      dossierFiles.flatMap((file) =>
        file.changedFunctions.map((item) => `${file.contextRepository?.id || 0}:${item.name}`),
      ),
    ).size,
    crossFileReferences: dossierFiles.reduce(
      (sum, file) => sum + file.referenceSummary.files,
      0,
    ),
    repositoryWarnings: repositories.filter((item) => !item.commitPresent).length,
    referenceWarnings: dossierFiles.filter((file) => !file.referenceScanComplete).length,
  }
  return {
    headSha: mr.headSha || mr.sha,
    baseSha: mr.baseSha || mr.mergeBaseSha || null,
    summary,
    dimensions: summarizeReviewDimensions(allFindings),
    topFindings,
    files: dossierFiles,
    repositories,
  }
}
