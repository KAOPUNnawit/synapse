import { describe, expect, it } from 'vitest';
import { errorText } from './errors.ts';

describe('errorText', () => {
  it('says what failed when the browser rejects with null', () => {
    expect(errorText(null, 'Starting the handout')).toBe('Starting the handout failed, and the browser gave no reason. Try again; if it fails again, try another browser.');
    expect(errorText(new Error(''), 'Building the deck')).toMatch(/^Building the deck failed/);
  });

  it('keeps the message of an error that has one', () => {
    expect(errorText(new Error('The PDF has no pages.'), 'Starting the handout')).toBe('The PDF has no pages.');
    expect(errorText('Quota exceeded', 'Starting the handout')).toBe('Quota exceeded');
  });
});
