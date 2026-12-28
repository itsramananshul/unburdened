// Kept apart from config.ts so that the section parsers config.ts imports can extend it
// while the modules are still loading.

export class ConfigError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super('Invalid configuration:\n' + errors.map((e) => ` - ${e}`).join('\n'));
    this.name = 'ConfigError';
    this.errors = errors;
  }
}
