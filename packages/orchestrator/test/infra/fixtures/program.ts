import * as random from "@pulumi/random";

/** A program small enough to run for real: one plain resource, one secret, no account. */
export async function program(
  input: { length: number },
  secrets: Record<string, string>,
  ctx: { app: string; stage: string },
) {
  const pet = new random.RandomPet("pet", { length: input.length });
  const password = new random.RandomPassword("password", { length: 20 });
  return {
    name: pet.id,
    password: password.result,
    where: `${ctx.app}/${ctx.stage}`,
    given: Object.keys(secrets).join(","),
  };
}
