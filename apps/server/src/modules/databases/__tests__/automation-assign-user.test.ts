import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPrisma } = vi.hoisted(() => {
  const mockPrisma = {
    database: { findFirst: vi.fn(), findUnique: vi.fn() },
    databaseProperty: { findFirst: vi.fn(), findMany: vi.fn() },
    databaseRow: { findUnique: vi.fn(), update: vi.fn() },
    organizationMember: { findUnique: vi.fn() },
    automation: {
      count: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    automationLog: { count: vi.fn(), create: vi.fn() },
  };
  return { mockPrisma };
});

vi.mock('../../../lib/prisma.js', () => ({ prisma: mockPrisma }));
vi.mock('../../audit/audit.service.js', () => ({ logAudit: vi.fn() }));
vi.mock('../../notifications/notifications.service.js', () => ({ createNotification: vi.fn() }));
vi.mock('../../notifications/notifications.prefs.service.js', () => ({ shouldSendEmail: vi.fn() }));
vi.mock('../../pages/pages.service.js', () => ({ createPage: vi.fn() }));

import {
  assertAssignUserTarget,
  createAutomation,
  updateAutomation,
} from '../automation.service.js';
import { runAutomations } from '../automation-engine.js';

const personProperty = { id: 'owner', databaseId: 'db-1', type: 'PERSON', config: null };
const member = { id: 'm-1', organizationId: 'org-1', userId: 'user-2' };

const assignAutomation = {
  id: 'auto-1',
  organizationId: 'org-1',
  databaseId: 'db-1',
  name: 'Assign new rows to Sam',
  isEnabled: true,
  triggerType: 'ROW_CREATED',
  triggerConfig: null,
  actionType: 'ASSIGN_USER',
  actionConfig: { propertyId: 'owner', userId: 'user-2' },
  createdById: 'user-1',
};

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.database.findFirst.mockResolvedValue({ id: 'db-1', organizationId: 'org-1' });
  mockPrisma.databaseProperty.findFirst.mockResolvedValue(personProperty);
  mockPrisma.databaseProperty.findMany.mockResolvedValue([]);
  mockPrisma.organizationMember.findUnique.mockResolvedValue(member);
  mockPrisma.automation.count.mockResolvedValue(0);
  mockPrisma.automation.create.mockImplementation(({ data }: { data: object }) => data);
  mockPrisma.automation.update.mockImplementation(({ data }: { data: object }) => data);
  mockPrisma.automationLog.count.mockResolvedValue(0);
});

describe('assertAssignUserTarget', () => {
  it('accepts a PERSON property and a member of the organisation', async () => {
    await expect(
      assertAssignUserTarget('org-1', 'db-1', { propertyId: 'owner', userId: 'user-2' })
    ).resolves.toEqual({ propertyId: 'owner', userId: 'user-2' });
    expect(mockPrisma.databaseProperty.findFirst).toHaveBeenCalledWith({
      where: { id: 'owner', databaseId: 'db-1' },
    });
    expect(mockPrisma.organizationMember.findUnique).toHaveBeenCalledWith({
      where: { organizationId_userId: { organizationId: 'org-1', userId: 'user-2' } },
    });
  });

  it.each([
    ['no config', null],
    ['no userId', { propertyId: 'owner' }],
    ['no propertyId', { userId: 'user-2' }],
    ['a userId that is not a string', { propertyId: 'owner', userId: 42 }],
  ])('refuses %s', async (_name, config) => {
    await expect(assertAssignUserTarget('org-1', 'db-1', config)).rejects.toThrow(
      'INVALID_AUTOMATION_CONFIG'
    );
  });

  it('refuses a property that is not PERSON', async () => {
    mockPrisma.databaseProperty.findFirst.mockResolvedValue({ ...personProperty, type: 'TEXT' });
    await expect(
      assertAssignUserTarget('org-1', 'db-1', { propertyId: 'owner', userId: 'user-2' })
    ).rejects.toThrow('INVALID_AUTOMATION_CONFIG');
  });

  it('refuses a property of another database', async () => {
    mockPrisma.databaseProperty.findFirst.mockResolvedValue(null);
    await expect(
      assertAssignUserTarget('org-1', 'db-1', { propertyId: 'elsewhere', userId: 'user-2' })
    ).rejects.toThrow('INVALID_AUTOMATION_CONFIG');
  });

  it('refuses a user who is not a member of the organisation', async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
    await expect(
      assertAssignUserTarget('org-1', 'db-1', { propertyId: 'owner', userId: 'outsider' })
    ).rejects.toThrow('INVALID_AUTOMATION_CONFIG');
  });
});

describe('createAutomation / updateAutomation with ASSIGN_USER', () => {
  it('creates a valid assign automation', async () => {
    await createAutomation(
      'org-1',
      'db-1',
      {
        name: 'Assign',
        triggerType: 'ROW_CREATED',
        actionType: 'ASSIGN_USER',
        actionConfig: { propertyId: 'owner', userId: 'user-2' },
      },
      'user-1'
    );
    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);
  });

  it('refuses to create one for a non-member', async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
    await expect(
      createAutomation(
        'org-1',
        'db-1',
        {
          name: 'Assign',
          triggerType: 'ROW_CREATED',
          actionType: 'ASSIGN_USER',
          actionConfig: { propertyId: 'owner', userId: 'outsider' },
        },
        'user-1'
      )
    ).rejects.toThrow('INVALID_AUTOMATION_CONFIG');
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it('checks the stored config when only the action type changes', async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...assignAutomation,
      actionType: 'SEND_NOTIFICATION',
      actionConfig: { message: 'hi' },
    });
    await expect(
      updateAutomation('org-1', 'auto-1', { actionType: 'ASSIGN_USER' }, 'user-1')
    ).rejects.toThrow('INVALID_AUTOMATION_CONFIG');
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it('checks a new user on an existing assign automation', async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(assignAutomation);
    mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
    await expect(
      updateAutomation(
        'org-1',
        'auto-1',
        { actionConfig: { propertyId: 'owner', userId: 'outsider' } },
        'user-1'
      )
    ).rejects.toThrow('INVALID_AUTOMATION_CONFIG');
  });

  it('lets a rename through without a member lookup for other actions', async () => {
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...assignAutomation,
      actionType: 'SEND_NOTIFICATION',
    });
    await updateAutomation('org-1', 'auto-1', { name: 'Renamed' }, 'user-1');
    expect(mockPrisma.organizationMember.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).toHaveBeenCalledTimes(1);
  });
});

describe('engine: ASSIGN_USER', () => {
  beforeEach(() => {
    mockPrisma.databaseRow.findUnique.mockResolvedValue({
      id: 'row-1',
      databaseId: 'db-1',
      cells: { title: 'Invoice' },
      createdById: 'user-1',
      recurrenceRule: null,
      recurrenceStatus: null,
    });
  });

  it('puts the user in the PERSON cell and logs success', async () => {
    mockPrisma.automation.findMany
      .mockResolvedValueOnce([assignAutomation])
      // PROPERTY_UPDATED run that follows the cell write
      .mockResolvedValueOnce([]);

    await runAutomations('db-1', 'ROW_CREATED', 'row-1');

    expect(mockPrisma.databaseRow.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { cells: { title: 'Invoice', owner: 'user-2' } },
    });
    expect(mockPrisma.automationLog.create.mock.calls[0]![0].data).toMatchObject({
      automationId: 'auto-1',
      status: 'SUCCESS',
    });
    // The cell write is a property update, so PROPERTY_UPDATED runs next
    expect(mockPrisma.automation.findMany).toHaveBeenLastCalledWith({
      where: { databaseId: 'db-1', isEnabled: true, triggerType: 'PROPERTY_UPDATED' },
    });
  });

  it('fails and writes nothing when the user left the organisation', async () => {
    mockPrisma.automation.findMany.mockResolvedValueOnce([assignAutomation]);
    mockPrisma.organizationMember.findUnique.mockResolvedValue(null);

    await runAutomations('db-1', 'ROW_CREATED', 'row-1');

    expect(mockPrisma.databaseRow.update).not.toHaveBeenCalled();
    expect(mockPrisma.automationLog.create.mock.calls[0]![0].data).toMatchObject({
      status: 'FAILED',
      errorMessage: 'INVALID_AUTOMATION_CONFIG',
    });
  });
});
