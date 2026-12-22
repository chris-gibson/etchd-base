import { z } from 'zod';
import { defineResource } from 'etchd-base';

export const ProfileSchema = z.object({
  identityId: z.string().min(1),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  email: z.email(),
  phoneNumber: z.string().regex(/^\+[1-9]\d{1,14}$/).optional(),
  age: z.number().int().min(0).max(150).optional(),
  heightCm: z.number().positive().max(300).optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;
export const profile = defineResource({
  ownerId: (p: Profile) => p.identityId,
  schema: ProfileSchema,
  actions: ['FIRST_NAME_UPDATED', 'LAST_NAME_UPDATED', 'EMAIL_UPDATED',
    'PHONE_NUMBER_UPDATED', 'AGE_UPDATED', 'HEIGHT_UPDATED'],
});

export const updates = [
  ['updateFirstName', 'firstName', 'FIRST_NAME_UPDATED', ProfileSchema.shape.firstName],
  ['updateLastName', 'lastName', 'LAST_NAME_UPDATED', ProfileSchema.shape.lastName],
  ['updateEmail', 'email', 'EMAIL_UPDATED', ProfileSchema.shape.email],
  ['updatePhoneNumber', 'phoneNumber', 'PHONE_NUMBER_UPDATED', ProfileSchema.shape.phoneNumber.unwrap().nullable()],
  ['updateAge', 'age', 'AGE_UPDATED', ProfileSchema.shape.age.unwrap().nullable()],
  ['updateHeight', 'heightCm', 'HEIGHT_UPDATED', ProfileSchema.shape.heightCm.unwrap().nullable()],
] as const;
