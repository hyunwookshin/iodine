import type { CSSProperties } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  BarChart3,
  Binary,
  BookOpen,
  Bookmark,
  Bot,
  Box,
  Braces,
  Brain,
  Bug,
  Cable,
  CheckCircle2,
  CircleDot,
  ClipboardList,
  Clock,
  Cloud,
  Code,
  Cog,
  Command,
  Compass,
  Component,
  Container,
  Cpu,
  Database,
  Diff,
  Eye,
  EyeOff,
  FileCode,
  FileText,
  Fingerprint,
  Flag,
  Flame,
  FlaskConical,
  Folder,
  FolderTree,
  Gauge,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Globe,
  GraduationCap,
  Hammer,
  HardDrive,
  History,
  Image,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  Lightbulb,
  ListChecks,
  Lock,
  MemoryStick,
  MessageSquare,
  Mic,
  Microscope,
  Network,
  NotebookPen,
  Package,
  Paintbrush,
  Palette,
  PanelLeft,
  Plug,
  Puzzle,
  Radio,
  Regex,
  Rocket,
  ScanSearch,
  Scissors,
  Search,
  Server,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Ship,
  SlidersHorizontal,
  Sparkles,
  SquareCode,
  Star,
  Stethoscope,
  SunMoon,
  Table,
  Tag,
  Target,
  Terminal,
  TestTube,
  Timer,
  Variable,
  Video,
  Volume2,
  WandSparkles,
  Webhook,
  Wifi,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';

export const DEFAULT_CONVERSATION_ICON = 'circle-dot';

export const CONVERSATION_ICONS: Readonly<Record<string, LucideIcon>> = {
  // Core / general
  'circle-dot': CircleDot,
  'sparkles': Sparkles,
  'lightbulb': Lightbulb,
  'compass': Compass,
  'target': Target,
  'flag': Flag,
  'bookmark': Bookmark,
  'tag': Tag,
  'star': Star,
  'zap': Zap,
  // Coding, debugging & fixes
  'code': Code,
  'file-code': FileCode,
  'braces': Braces,
  'bug': Bug,
  'wrench': Wrench,
  'hammer': Hammer,
  'wand-sparkles': WandSparkles,
  'scissors': Scissors,
  'diff': Diff,
  'binary': Binary,
  'regex': Regex,
  'variable': Variable,
  'square-code': SquareCode,
  'puzzle': Puzzle,
  // Terminal, CLI & DevOps
  'terminal': Terminal,
  'command': Command,
  'server': Server,
  'cloud': Cloud,
  'container': Container,
  'box': Box,
  'package': Package,
  'rocket': Rocket,
  'ship': Ship,
  'workflow': Workflow,
  'cog': Cog,
  'settings': Settings,
  // Git & version control
  'git-branch': GitBranch,
  'git-commit-horizontal': GitCommitHorizontal,
  'git-merge': GitMerge,
  'git-pull-request': GitPullRequest,
  'history': History,
  'archive': Archive,
  // Data, databases & APIs
  'database': Database,
  'table': Table,
  'hard-drive': HardDrive,
  'webhook': Webhook,
  'globe': Globe,
  'network': Network,
  'wifi': Wifi,
  'radio': Radio,
  'cable': Cable,
  'plug': Plug,
  // Architecture, performance & system
  'cpu': Cpu,
  'memory-stick': MemoryStick,
  'layers': Layers,
  'layout-grid': LayoutGrid,
  'component': Component,
  'gauge': Gauge,
  'activity': Activity,
  'flame': Flame,
  'timer': Timer,
  'clock': Clock,
  // Security, auth & privacy
  'shield': Shield,
  'shield-alert': ShieldAlert,
  'shield-check': ShieldCheck,
  'lock': Lock,
  'key-round': KeyRound,
  'fingerprint': Fingerprint,
  'eye': Eye,
  'eye-off': EyeOff,
  // Testing, quality & diagnostics
  'flask-conical': FlaskConical,
  'test-tube': TestTube,
  'check-circle-2': CheckCircle2,
  'alert-triangle': AlertTriangle,
  'stethoscope': Stethoscope,
  'microscope': Microscope,
  'search': Search,
  'scan-search': ScanSearch,
  // UI, design & media
  'palette': Palette,
  'paintbrush': Paintbrush,
  'sun-moon': SunMoon,
  'layout-dashboard': LayoutDashboard,
  'panel-left': PanelLeft,
  'sliders-horizontal': SlidersHorizontal,
  'image': Image,
  'mic': Mic,
  'volume-2': Volume2,
  'video': Video,
  // Files, docs, learning & AI
  'file-text': FileText,
  'folder': Folder,
  'folder-tree': FolderTree,
  'book-open': BookOpen,
  'graduation-cap': GraduationCap,
  'notebook-pen': NotebookPen,
  'list-checks': ListChecks,
  'clipboard-list': ClipboardList,
  'bot': Bot,
  'brain': Brain,
  'message-square': MessageSquare,
  'bar-chart-3': BarChart3,
};

interface ConversationIconProps {
  name?: string;
  size?: number;
  style?: CSSProperties;
}

function FilledDotIcon({ size, style }: { size: number; style?: CSSProperties }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-conversation-icon={DEFAULT_CONVERSATION_ICON}
      data-filled-dot="true"
      style={{ flexShrink: 0, color: 'var(--color-text-secondary)', ...style }}
    >
      <circle cx="12" cy="12" r="5" fill="currentColor" />
    </svg>
  );
}

export function ConversationIcon({ name, size = 13, style }: ConversationIconProps) {
  const resolvedName = name && Object.prototype.hasOwnProperty.call(CONVERSATION_ICONS, name)
    ? name
    : DEFAULT_CONVERSATION_ICON;
  if (resolvedName === DEFAULT_CONVERSATION_ICON) {
    return <FilledDotIcon size={size} style={style} />;
  }
  const Icon = CONVERSATION_ICONS[resolvedName] ?? CircleDot;
  return (
    <Icon
      size={size}
      strokeWidth={1.8}
      aria-hidden="true"
      data-conversation-icon={resolvedName}
      style={{ flexShrink: 0, color: 'var(--color-text-secondary)', ...style }}
    />
  );
}

