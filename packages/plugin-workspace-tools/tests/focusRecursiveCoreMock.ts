// Mock the core Yarn modules. The real module is loaded first: modules it loads require it again, which would run
// this factory while it is still half loaded
jest.requireActual(`@yarnpkg/core`);
jest.mock(`@yarnpkg/core`, () => ({
  ...jest.requireActual(`@yarnpkg/core`),
  Cache: {find: jest.fn()},
  Configuration: {find: jest.fn(), get: jest.fn()},
  Project: {find: jest.fn()},
  formatUtils: {pretty: jest.fn((config: unknown, value) => value)},
  StreamReport: {
    start: jest.fn().mockImplementation(async (config, callback) => {
      const mockReport = {
        reportError: jest.fn(),
        reportWarning: jest.fn(),
        reportInfo: jest.fn(),
        reportJson: jest.fn(),
        reportProgress: jest.fn(),
        finalize: jest.fn(),
        hasErrors: jest.fn(),
        hasWarnings: jest.fn(),
        exitCode: jest.fn().mockReturnValue(0),
      };
      await callback(mockReport);
      return mockReport;
    }),
  },
}));
