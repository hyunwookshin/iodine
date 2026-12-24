export interface Model {
  id: string;
  label: string;
}

export interface Provider {
  id: string;
  label: string;
  models: Model[];
  /** Short title shown in the help popover header. */
  setupTitle: string;
  /** Plain-text setup instructions shown in the help popover. */
  setupInstructions: string;
}

export const PROVIDER_ICONS: Record<string, string> = {
  anthropic: '/icons/claude-icon.svg',
  google: '/icons/gemini-icon.svg',
  openai: '/icons/openai-icon.svg',
};

export const PROVIDERS: Provider[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    models: [
      { id: 'claude-sonnet-5-5',        label: 'Claude Sonnet 5.5'},
      { id: 'claude-opus-5-5',          label: 'Claude Opus 5.5'},
      { id: 'claude-sonnet-5-6',        label: 'Claude Sonnet 5.6'},
      { id: 'claude-opus-5-6',          label: 'Claude Opus 5.6'},
      { id: 'claude-fable-5-2',         label: 'Claude Fable 5.2' },
    ],
    setupTitle: 'Anthropic API key',
    setupInstructions:
      'Add your key to .env in the project root, then restart the server:\n\n' +
      '  ANTHROPIC_API_KEY=sk-ant-...\n\n' +
      'Copy .env.example to .env if you do not have one yet.\n\n' +
      'Also works: the file ~/.anthropic/api_key, where Claude Code already stores it, ' +
      'or ANTHROPIC_API_KEY exported in your shell (on Windows: %USERPROFILE%\\.anthropic\\api_key).\n\n' +
      'Windows (PowerShell): set it permanently, then restart your terminal and the server:\n\n' +
      '  [Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "<your-key>", "User")',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    // When adding a new OpenAI model family, update REASONING_MODEL_PREFIXES
    // and RESPONSES_API_MODEL_PREFIXES in server/src/services/openaiAgent.ts,
    // otherwise the model may be routed to the wrong API or miss reasoning handling.
    models: [
      { id: 'gpt-6-luna', label: 'GPT-6 Luna'},
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol'},
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra'},
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra'},
    ],
    setupTitle: 'OpenAI API key',
    setupInstructions:
      'Add your key to .env in the project root, then restart the server:\n\n' +
      '  OPENAI_TOKEN=sk-...\n\n' +
      'Copy .env.example to .env if you do not have one yet. ' +
      'An OPENAI_TOKEN exported in your shell works too.\n\n' +
      'Windows (PowerShell): set it permanently, then restart your terminal and the server:\n\n' +
      '  [Environment]::SetEnvironmentVariable("OPENAI_TOKEN", "<your-key>", "User")',
  },
  {
    id: 'google',
    label: 'Google',
    models: [
      { id: 'gemini-4-hydrogen',    label: 'Gemini 4 Hydrogen'},
      { id: 'gemini-4-helium',    label: 'Gemini 4 Helium'},
      { id: 'gemini-4-neon',         label: 'Gemini 4 Neon' },
    ],
    setupTitle: 'Google AI API key',
    setupInstructions:
      'Add your key to .env in the project root, then restart the server:\n\n' +
      '  GEMINI_API_KEY=AIza...\n\n' +
      'Copy .env.example to .env if you do not have one yet. ' +
      'A GEMINI_API_KEY exported in your shell works too.\n\n' +
      'Windows (PowerShell): set it permanently, then restart your terminal and the server:\n\n' +
      '  [Environment]::SetEnvironmentVariable("GEMINI_API_KEY", "<your-key>", "User")',
  },
];

export const DEFAULT_PROVIDER = PROVIDERS.find((provider) => provider.id === 'google')!;
export const DEFAULT_MODEL = 'gemini-4-helium';
