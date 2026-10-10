# linkcheck

Static linkage checker for the NMS adapter packages of a plugin jar. It finds every method, field and
class reference that would throw `NoSuchMethodError`, `NoSuchFieldError`, `NoClassDefFoundError` or
`IncompatibleClassChangeError` against a given server runtime, without starting a server or loading any
server class (class bytes are parsed with ASM only).

## Usage

Needs JDK 25 and an ASM 9.9.x jar (found in the Gradle cache). Run from this directory:

```
java -cp asm-9.9.1.jar LinkCheck.java \
  --plugin lycohinya-fawe.jar \
  --runtime path/to/lecithin-26.3.jar \
  --runtime path/to/libraries \
  --pkg com/sk89q/worldedit/bukkit/adapter/impl/v26_3,com/sk89q/worldedit/bukkit/adapter/impl/fawe/v26_3 \
  --label 263-vs-A
```

- `--runtime` may be repeated; each value is a jar or a directory (searched recursively for `*.jar`).
  The first jar that contains a class wins.
- `--pkg` is a comma-separated list of package prefixes (subpackages included); `--plugin` classes are
  looked up before runtime classes, then the JDK.
- Output: summary on stdout, full report in `report-<label>.txt` (override with `--out`).
  Exit code is 1 when anything is unresolved.
- Copy the plugin jar elsewhere first if a build may overwrite it while you scan.

## What is checked

Method and field references (JVMS 5.4.3 resolution: superclass chain, then superinterfaces), invokedynamic
bootstrap handles and constants, `NEW` / `CHECKCAST` / `INSTANCEOF` / `ANEWARRAY` / `MULTIANEWARRAY` /
`LDC` class types, catch types and class headers (super and interfaces). Static vs instance mismatches and
`invokeinterface` / `invokevirtual` on the wrong kind of owner are reported as `KIND_MISMATCH`.
Signature-polymorphic `MethodHandle` / `VarHandle` calls are accepted. Not checked: member descriptor
types, access rights (`IllegalAccessError`), abstract-method overrides (`AbstractMethodError`).

Report categories: `CLASS_MISSING`, `METHOD_MISSING`, `FIELD_MISSING`, `KIND_MISMATCH`. Unresolved
references are grouped by owner, each with the referencing `class.method` sites.
