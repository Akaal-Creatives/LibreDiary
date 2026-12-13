import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma, mockChatCompletion } = vi.hoisted(() => {
  return {
    mockPrisma: {
      organization: {
        findUnique: vi.fn(),
      },
    },
    mockChatCompletion: vi.fn(),
  };
});

vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));

vi.mock('../ai.service.js', () => ({
  chatCompletion: mockChatCompletion,
}));

import { translateText, clearTranslationCache } from '../translation.service.js';

describe('Translation Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTranslationCache();
  });

  const validInput = {
    text: 'Hello, world!',
    targetLanguage: 'Spanish',
    organizationId: 'org-123',
  };

  // ===========================================
  // Encrypted workspace (LD-20.1, D-3 (a))
  // ===========================================

  it('should refuse an encrypted workspace and send no text to the model', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true, isEncrypted: true });

    await expect(translateText(validInput)).rejects.toThrow('AI_DISABLED_ENCRYPTED');
    expect(mockChatCompletion).not.toHaveBeenCalled();
  });

  it('should refuse an encrypted workspace before it reads the cache', async () => {
    // A plain workspace fills the cache with this text (the cache is not per workspace)
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true, isEncrypted: false });
    mockChatCompletion.mockResolvedValue({ choices: [{ message: { content: 'Hola' } }] });
    await translateText(validInput);

    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true, isEncrypted: true });
    await expect(translateText(validInput)).rejects.toThrow('AI_DISABLED_ENCRYPTED');
  });

  // ===========================================
  // Successful translation
  // ===========================================

  it('should call chatCompletion with correct system prompt and user message', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({
      choices: [{ message: { content: 'Hola, mundo!' } }],
    });

    await translateText(validInput);

    expect(mockChatCompletion).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining('Spanish'),
        }),
        expect.objectContaining({
          role: 'user',
          content: 'Hello, world!',
        }),
      ]),
      { temperature: 0.3 }
    );
  });

  it('should extract translated text from response choices[0].message.content', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({
      choices: [{ message: { content: '  Hola, mundo!  ' } }],
    });

    const result = await translateText(validInput);

    expect(result.translatedText).toBe('Hola, mundo!');
  });

  it('should use temperature 0.3 for deterministic output', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({
      choices: [{ message: { content: 'Bonjour' } }],
    });

    await translateText({ ...validInput, targetLanguage: 'French' });

    expect(mockChatCompletion).toHaveBeenCalledWith(expect.any(Array), { temperature: 0.3 });
  });

  // ===========================================
  // Error cases
  // ===========================================

  it('should throw AI_DISABLED when org aiEnabled is false', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: false });

    await expect(translateText(validInput)).rejects.toThrow('AI_DISABLED');
  });

  it('should throw AI_DISABLED when org not found', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue(null);

    await expect(translateText(validInput)).rejects.toThrow('AI_DISABLED');
  });

  it('should propagate "AI is disabled" from chatCompletion', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockRejectedValue(new Error('AI is disabled'));

    await expect(translateText(validInput)).rejects.toThrow('AI is disabled');
  });

  it('should propagate "No API key configured" from chatCompletion', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockRejectedValue(new Error('No API key configured'));

    await expect(translateText(validInput)).rejects.toThrow('No API key configured');
  });

  it('should throw TRANSLATION_FAILED when response has no choices', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({ choices: [] });

    await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');
  });

  it('should throw TRANSLATION_FAILED when response has empty content', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({
      choices: [{ message: { content: '   ' } }],
    });

    await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');
  });

  it('should throw TRANSLATION_FAILED when chatCompletion throws unexpected error', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockRejectedValue(new Error('OpenRouter API error (500): Server error'));

    await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');
  });

  // ===========================================
  // Prisma query verification
  // ===========================================

  it('should query prisma with correct where and select args', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({
      choices: [{ message: { content: 'Hola' } }],
    });

    await translateText(validInput);

    expect(mockPrisma.organization.findUnique).toHaveBeenCalledWith({
      where: { id: 'org-123' },
      select: { aiEnabled: true, isEncrypted: true },
    });
  });

  // ===========================================
  // Non-Error throw from chatCompletion
  // ===========================================

  it('should throw TRANSLATION_FAILED when chatCompletion throws a non-Error value', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockRejectedValue('string error');

    await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');
  });

  // ===========================================
  // Edge cases for response shape
  // ===========================================

  it('should throw TRANSLATION_FAILED when response has undefined choices', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({});

    await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');
  });

  it('should throw TRANSLATION_FAILED when message content is null', async () => {
    mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
    mockChatCompletion.mockResolvedValue({
      choices: [{ message: { content: null } }],
    });

    await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');
  });

  // ===========================================
  // Translation cache
  // ===========================================

  describe('translation cache', () => {
    it('should return cached result for identical request', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
      mockChatCompletion.mockResolvedValue({
        choices: [{ message: { content: 'Hola, mundo!' } }],
      });

      // First call — goes to AI
      const result1 = await translateText(validInput);
      expect(mockChatCompletion).toHaveBeenCalledTimes(1);

      // Second call — should use cache
      const result2 = await translateText(validInput);
      expect(mockChatCompletion).toHaveBeenCalledTimes(1); // Still 1
      expect(result2.translatedText).toBe(result1.translatedText);
    });

    it('should not cache across different target languages', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
      mockChatCompletion
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Hola' } }] })
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Bonjour' } }] });

      await translateText(validInput);
      await translateText({ ...validInput, targetLanguage: 'French' });

      expect(mockChatCompletion).toHaveBeenCalledTimes(2);
    });

    it('should not cache across different text inputs', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
      mockChatCompletion
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Hola' } }] })
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Adios' } }] });

      await translateText(validInput);
      await translateText({ ...validInput, text: 'Goodbye' });

      expect(mockChatCompletion).toHaveBeenCalledTimes(2);
    });

    it('should not cache failed translations', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
      mockChatCompletion
        .mockRejectedValueOnce(new Error('API error'))
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Hola' } }] });

      await expect(translateText(validInput)).rejects.toThrow('TRANSLATION_FAILED');

      // Retry should hit the API again, not return cached error
      const result = await translateText(validInput);
      expect(result.translatedText).toBe('Hola');
      expect(mockChatCompletion).toHaveBeenCalledTimes(2);
    });

    it('clearTranslationCache should flush the cache', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ aiEnabled: true });
      mockChatCompletion.mockResolvedValue({
        choices: [{ message: { content: 'Hola' } }],
      });

      await translateText(validInput);
      expect(mockChatCompletion).toHaveBeenCalledTimes(1);

      clearTranslationCache();

      await translateText(validInput);
      expect(mockChatCompletion).toHaveBeenCalledTimes(2);
    });
  });
});
