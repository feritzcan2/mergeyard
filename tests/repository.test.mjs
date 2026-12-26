import test from "node:test";
import assert from "node:assert/strict";
import { repositorySlug } from "../ui/repository.ts";
test("GitHub repository names, web and clone links normalize to the same project", () => {
  for (const input of [
    "Org/demo-project",
    " https://github.com/Org/demo-project ",
    "https://github.com/Org/demo-project/",
    "https://github.com/Org/demo-project.git",
    "git@github.com:Org/demo-project.git",
  ])
    assert.equal(repositorySlug(input), "Org/demo-project");
  for (const input of [
    "demo",
    "../foo",
    "foo/.git",
    "https://github.com/Org/demo/pull/42",
    "https://github.com.example/Org/demo",
    "https://other.example/Org/demo",
    "https://secret@github.com/Org/demo",
  ])
    assert.equal(repositorySlug(input), null);
});
