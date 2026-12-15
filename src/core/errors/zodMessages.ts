import { z } from 'zod';

/**
 * Plain-English messages for the most common Zod failures, set once for the whole app. Without this a
 * missing field reads "Invalid input: expected string, received undefined" in every form.
 * Returning undefined keeps Zod's own message for everything else, including custom messages.
 */
z.config({
  customError: (issue) => {
    if (issue.code === 'invalid_type') {
      if (issue.input === undefined || issue.input === null) return 'Required';
      if (issue.expected === 'number' || issue.expected === 'int') return 'Enter a number';
    }
    if (issue.code === 'invalid_value') {
      const values = (issue.values ?? []).map((v) => String(v).replace(/_/g, ' '));
      return issue.input === undefined || issue.input === null || values.length < 2 || values.length > 12 ? 'Choose one' : `Choose one of: ${values.join(', ')}`;
    }
    return undefined;
  },
});
