import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ConstantDynamic;
import org.objectweb.asm.Handle;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;

import java.io.IOException;
import java.io.InputStream;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.stream.Stream;

/**
 * Static linkage checker. Parses classes of given packages in a plugin jar with ASM and checks that every
 * method / field / class reference resolves (JVMS 5.4.3) against plugin jar + runtime classpath + JDK,
 * walking class hierarchies from class bytes only (no server class is ever loaded or initialised).
 *
 * Usage: java -cp asm.jar LinkCheck.java --plugin P.jar --runtime SERVER.jar --runtime LIBDIR
 *            --pkg a/b/c,d/e/f --label NAME [--out report.txt]
 */
public class LinkCheck {

    // ---------- class sources ----------
    static final class Src {
        final JarFile jar;
        final String entry;
        Src(JarFile jar, String entry) { this.jar = jar; this.entry = entry; }
        byte[] read() throws IOException {
            try (InputStream in = jar.getInputStream(jar.getEntry(entry))) { return in.readAllBytes(); }
        }
    }

    static final Map<String, Src> pluginIdx = new HashMap<>();
    static final Map<String, Src> runtimeIdx = new HashMap<>();
    static final List<JarFile> openJars = new ArrayList<>();

    static int indexJar(Path p, Map<String, Src> into) throws IOException {
        JarFile jf = new JarFile(p.toFile());
        openJars.add(jf);
        int n = 0;
        for (Enumeration<JarEntry> en = jf.entries(); en.hasMoreElements(); ) {
            JarEntry e = en.nextElement();
            String nm = e.getName();
            if (!nm.endsWith(".class") || nm.startsWith("META-INF/")) continue; // skip multi-release overlays
            into.putIfAbsent(nm.substring(0, nm.length() - 6), new Src(jf, nm)); // first wins
            n++;
        }
        return n;
    }

    // ---------- class model ----------
    static final class ClassInfo {
        String name, superName, origin;
        String[] interfaces = new String[0];
        int access;
        final Map<String, Integer> methods = new HashMap<>(); // name+desc -> access
        final Map<String, Integer> fields = new HashMap<>();  // name+" "+desc -> access
        boolean isInterface() { return (access & Opcodes.ACC_INTERFACE) != 0; }
    }

    static final Map<String, ClassInfo> cache = new HashMap<>();
    static final ClassInfo NONE = new ClassInfo();

    static ClassInfo lookup(String name) {
        ClassInfo ci = cache.get(name);
        if (ci != null) return ci == NONE ? null : ci;
        byte[] bytes = null;
        String origin = null;
        try {
            Src s = pluginIdx.get(name);
            if (s != null) { bytes = s.read(); origin = "plugin"; }
            else if ((s = runtimeIdx.get(name)) != null) { bytes = s.read(); origin = "runtime"; }
            else {
                String res = name + ".class";
                InputStream in = ClassLoader.getPlatformClassLoader().getResourceAsStream(res);
                if (in == null) in = ClassLoader.getSystemClassLoader().getResourceAsStream(res);
                if (in != null && (name.startsWith("java/") || name.startsWith("javax/") || name.startsWith("jdk/")
                        || name.startsWith("sun/") || name.startsWith("com/sun/") || name.startsWith("org/w3c/")
                        || name.startsWith("org/xml/") || name.startsWith("org/ietf/"))) {
                    try (InputStream in2 = in) { bytes = in2.readAllBytes(); }
                    origin = "jdk";
                } else if (in != null) in.close();
            }
        } catch (IOException e) {
            throw new RuntimeException("read " + name, e);
        }
        if (bytes == null) { cache.put(name, NONE); return null; }
        final ClassInfo out = new ClassInfo();
        out.origin = origin;
        new ClassReader(bytes).accept(new ClassVisitor(Opcodes.ASM9) {
            @Override public void visit(int v, int acc, String n, String sig, String sup, String[] itfs) {
                out.name = n; out.access = acc; out.superName = sup;
                if (itfs != null) out.interfaces = itfs;
            }
            @Override public MethodVisitor visitMethod(int acc, String n, String d, String sig, String[] ex) {
                out.methods.put(n + d, acc); return null;
            }
            @Override public org.objectweb.asm.FieldVisitor visitField(int acc, String n, String d, String sig, Object val) {
                out.fields.put(n + " " + d, acc); return null;
            }
        }, ClassReader.SKIP_CODE | ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
        cache.put(name, out);
        return out;
    }

    // ---------- references ----------
    static final class Ref {
        final String kind;   // INVOKEVIRTUAL, INVOKESTATIC, INVOKESPECIAL, INVOKEINTERFACE, GETFIELD, GETSTATIC, PUTFIELD, PUTSTATIC, CLASS
        final String owner, name, desc;
        final boolean itf;
        final String key;
        Ref(String kind, String owner, String name, String desc, boolean itf) {
            this.kind = kind; this.owner = owner; this.name = name; this.desc = desc; this.itf = itf;
            this.key = kind + "|" + owner + "|" + name + "|" + desc + "|" + itf;
        }
        boolean isMethod() { return kind.startsWith("INVOKE"); }
        boolean isField() { return kind.endsWith("FIELD") || kind.endsWith("STATIC") && !kind.startsWith("INVOKE"); }
    }

    static final Map<String, Ref> uniqueRefs = new LinkedHashMap<>();
    static final Map<String, Map<String, Integer>> sites = new HashMap<>(); // ref key -> site -> count
    static long totalSites = 0;
    static int classesScanned = 0;

    static void add(Ref r, String site) {
        uniqueRefs.putIfAbsent(r.key, r);
        sites.computeIfAbsent(r.key, k -> new LinkedHashMap<>()).merge(site, 1, Integer::sum);
        totalSites++;
    }

    static void addClass(String internal, String site) {
        if (internal == null) return;
        if (internal.startsWith("[")) {
            Type t = Type.getType(internal);
            if (t.getSort() == Type.ARRAY) t = t.getElementType();
            if (t.getSort() != Type.OBJECT) return;
            internal = t.getInternalName();
        }
        add(new Ref("CLASS", internal, null, null, false), site);
    }

    static void addType(Type t, String site) {
        if (t.getSort() == Type.ARRAY) t = t.getElementType();
        if (t.getSort() == Type.OBJECT) addClass(t.getInternalName(), site);
    }

    static void addHandle(Handle h, String site) {
        String kind;
        switch (h.getTag()) {
            case Opcodes.H_GETFIELD -> kind = "GETFIELD";
            case Opcodes.H_GETSTATIC -> kind = "GETSTATIC";
            case Opcodes.H_PUTFIELD -> kind = "PUTFIELD";
            case Opcodes.H_PUTSTATIC -> kind = "PUTSTATIC";
            case Opcodes.H_INVOKEVIRTUAL -> kind = "INVOKEVIRTUAL";
            case Opcodes.H_INVOKESTATIC -> kind = "INVOKESTATIC";
            case Opcodes.H_INVOKESPECIAL, Opcodes.H_NEWINVOKESPECIAL -> kind = "INVOKESPECIAL";
            case Opcodes.H_INVOKEINTERFACE -> kind = "INVOKEINTERFACE";
            default -> { return; }
        }
        if (h.getTag() == Opcodes.H_INVOKESPECIAL && h.isInterface()) kind = "INVOKESPECIAL";
        add(new Ref(kind, h.getOwner(), h.getName(), h.getDesc(), h.isInterface()), site + " [handle]");
    }

    static void addConstant(Object c, String site) {
        if (c instanceof Type t) {
            if (t.getSort() == Type.OBJECT || t.getSort() == Type.ARRAY) addType(t, site);
        } else if (c instanceof Handle h) {
            addHandle(h, site);
        } else if (c instanceof ConstantDynamic cd) {
            addHandle(cd.getBootstrapMethod(), site);
            for (int i = 0; i < cd.getBootstrapMethodArgumentCount(); i++) addConstant(cd.getBootstrapMethodArgument(i), site);
        }
    }

    static final class MV extends MethodVisitor {
        final String site;
        MV(String site) { super(Opcodes.ASM9); this.site = site; }
        @Override public void visitMethodInsn(int op, String owner, String name, String desc, boolean itf) {
            String k = switch (op) {
                case Opcodes.INVOKEVIRTUAL -> "INVOKEVIRTUAL";
                case Opcodes.INVOKESPECIAL -> "INVOKESPECIAL";
                case Opcodes.INVOKESTATIC -> "INVOKESTATIC";
                default -> "INVOKEINTERFACE";
            };
            add(new Ref(k, owner, name, desc, itf), site);
        }
        @Override public void visitFieldInsn(int op, String owner, String name, String desc) {
            String k = switch (op) {
                case Opcodes.GETFIELD -> "GETFIELD";
                case Opcodes.GETSTATIC -> "GETSTATIC";
                case Opcodes.PUTFIELD -> "PUTFIELD";
                default -> "PUTSTATIC";
            };
            add(new Ref(k, owner, name, desc, false), site);
        }
        @Override public void visitTypeInsn(int op, String type) { addClass(type, site); }
        @Override public void visitMultiANewArrayInsn(String desc, int dims) { addClass(desc, site); }
        @Override public void visitLdcInsn(Object v) { addConstant(v, site); }
        @Override public void visitInvokeDynamicInsn(String name, String desc, Handle bsm, Object... args) {
            addHandle(bsm, site);
            for (Object a : args) addConstant(a, site);
        }
        @Override public void visitTryCatchBlock(org.objectweb.asm.Label s, org.objectweb.asm.Label e, org.objectweb.asm.Label h, String type) {
            if (type != null) addClass(type, site + " [catch]");
        }
    }

    static void scan(byte[] bytes) {
        classesScanned++;
        new ClassReader(bytes).accept(new ClassVisitor(Opcodes.ASM9) {
            String cname;
            @Override public void visit(int v, int acc, String n, String sig, String sup, String[] itfs) {
                cname = n;
                if (sup != null) addClass(sup, n + " [class header: super]");
                if (itfs != null) for (String i : itfs) addClass(i, n + " [class header: interface]");
            }
            @Override public MethodVisitor visitMethod(int acc, String n, String d, String sig, String[] ex) {
                return new MV(cname + "." + n + d);
            }
        }, ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
    }

    // ---------- resolution ----------
    /** Result of resolving a member: null reason == OK. */
    static final class Found { ClassInfo owner; int access; }

    static Found findMethod(ClassInfo start, String key, Set<String> missing) {
        // 1. class chain
        ClassInfo c = start;
        Set<String> seen = new HashSet<>();
        while (c != null && seen.add(c.name)) {
            Integer a = c.methods.get(key);
            if (a != null) { Found f = new Found(); f.owner = c; f.access = a; return f; }
            if (c.superName == null) break;
            ClassInfo n = lookup(c.superName);
            if (n == null) { missing.add(c.superName); break; }
            c = n;
        }
        // 2. all superinterfaces of the whole chain
        ArrayDeque<String> q = new ArrayDeque<>();
        Set<String> done = new HashSet<>();
        for (ClassInfo x = start, guard = null; x != null; ) {
            q.addAll(List.of(x.interfaces));
            if (x.superName == null) break;
            x = lookup(x.superName);
            if (x == guard) break;
        }
        while (!q.isEmpty()) {
            String in = q.poll();
            if (!done.add(in)) continue;
            ClassInfo ic = lookup(in);
            if (ic == null) { missing.add(in); continue; }
            Integer a = ic.methods.get(key);
            if (a != null) { Found f = new Found(); f.owner = ic; f.access = a; return f; }
            q.addAll(List.of(ic.interfaces));
        }
        return null;
    }

    static Found findField(ClassInfo c, String key, Set<String> missing, Set<String> seen) {
        if (c == null || !seen.add(c.name)) return null;
        Integer a = c.fields.get(key);
        if (a != null) { Found f = new Found(); f.owner = c; f.access = a; return f; }
        for (String i : c.interfaces) {
            ClassInfo ic = lookup(i);
            if (ic == null) { missing.add(i); continue; }
            Found f = findField(ic, key, missing, seen);
            if (f != null) return f;
        }
        if (c.superName != null) {
            ClassInfo sc = lookup(c.superName);
            if (sc == null) { missing.add(c.superName); return null; }
            return findField(sc, key, missing, seen);
        }
        return null;
    }

    /** @return null when OK, otherwise [category, reason]. */
    static String[] resolve(Ref r) {
        String owner = r.owner;
        if (owner.startsWith("[")) {
            // array owner: member lookups go to Object (clone, getClass, ...); just make sure element class exists
            Type t = Type.getType(owner);
            if (t.getSort() == Type.ARRAY) t = t.getElementType();
            if (t.getSort() == Type.OBJECT && lookup(t.getInternalName()) == null)
                return new String[]{"CLASS_MISSING", "array element class missing: " + t.getInternalName()};
            return null;
        }
        ClassInfo ci = lookup(owner);
        if (ci == null) return new String[]{"CLASS_MISSING", "class not found (NoClassDefFoundError)"};
        if (r.kind.equals("CLASS")) return null;
        boolean sigPoly = owner.equals("java/lang/invoke/MethodHandle") || owner.equals("java/lang/invoke/VarHandle");
        Set<String> missing = new java.util.TreeSet<>();
        if (r.isMethod()) {
            if (r.name.equals("<init>") || r.name.equals("<clinit>")) {
                Integer a = ci.methods.get(r.name + r.desc);
                if (a == null) return new String[]{"METHOD_MISSING", "constructor not found (NoSuchMethodError)"};
                return null;
            }
            Found f = findMethod(ci, r.name + r.desc, missing);
            if (f == null) {
                if (sigPoly) return null;
                String why = "method not found (NoSuchMethodError)";
                if (!missing.isEmpty()) why += "; hierarchy incomplete, missing " + missing;
                return new String[]{"METHOD_MISSING", why};
            }
            boolean isStatic = (f.access & Opcodes.ACC_STATIC) != 0;
            if (r.kind.equals("INVOKESTATIC") != isStatic)
                return new String[]{"KIND_MISMATCH", (isStatic ? "target is static but " : "target is not static but ") + r.kind + " (IncompatibleClassChangeError); declared in " + f.owner.name};
            boolean ownerItf = ci.isInterface();
            if (r.kind.equals("INVOKEINTERFACE") && !ownerItf)
                return new String[]{"KIND_MISMATCH", "INVOKEINTERFACE on a class (IncompatibleClassChangeError)"};
            if (r.kind.equals("INVOKEVIRTUAL") && ownerItf)
                return new String[]{"KIND_MISMATCH", "INVOKEVIRTUAL on an interface (IncompatibleClassChangeError)"};
            if (r.itf != ownerItf && !r.kind.equals("INVOKEINTERFACE") && !r.kind.equals("INVOKEVIRTUAL"))
                return new String[]{"KIND_MISMATCH", "InterfaceMethodref flag=" + r.itf + " but owner interface=" + ownerItf + " (IncompatibleClassChangeError)"};
            return null;
        } else {
            Found f = findField(ci, r.name + " " + r.desc, missing, new HashSet<>());
            if (f == null) {
                String why = "field not found (NoSuchFieldError)";
                if (!missing.isEmpty()) why += "; hierarchy incomplete, missing " + missing;
                return new String[]{"FIELD_MISSING", why};
            }
            boolean isStatic = (f.access & Opcodes.ACC_STATIC) != 0;
            boolean wantStatic = r.kind.equals("GETSTATIC") || r.kind.equals("PUTSTATIC");
            if (isStatic != wantStatic)
                return new String[]{"KIND_MISMATCH", "field static=" + isStatic + " but " + r.kind + " (IncompatibleClassChangeError); declared in " + f.owner.name};
            return null;
        }
    }

    // ---------- main ----------
    public static void main(String[] args) throws Exception {
        String plugin = null, label = "run", out = null;
        List<String> runtimes = new ArrayList<>();
        List<String> pkgs = new ArrayList<>();
        for (int i = 0; i < args.length; i++) {
            switch (args[i]) {
                case "--plugin" -> plugin = args[++i];
                case "--runtime" -> runtimes.add(args[++i]);
                case "--pkg" -> { for (String p : args[++i].split(",")) if (!p.isBlank()) pkgs.add(p.trim().replace('.', '/').replaceAll("/+$", "")); }
                case "--label" -> label = args[++i];
                case "--out" -> out = args[++i];
                default -> { System.err.println("unknown arg " + args[i]); System.exit(2); }
            }
        }
        if (plugin == null || runtimes.isEmpty() || pkgs.isEmpty()) {
            System.err.println("usage: --plugin P.jar --runtime <jar|dir> [--runtime ...] --pkg a/b,c/d --label L [--out file]");
            System.exit(2);
        }
        if (out == null) out = "report-" + label + ".txt";

        long t0 = System.currentTimeMillis();
        Path pj = Paths.get(plugin);
        int pluginClasses = indexJar(pj, pluginIdx);
        int rtJars = 0, rtClasses = 0;
        for (String r : runtimes) {
            Path p = Paths.get(r);
            if (Files.isDirectory(p)) {
                List<Path> jars;
                try (Stream<Path> s = Files.walk(p)) { jars = s.filter(x -> x.toString().endsWith(".jar")).sorted().toList(); }
                for (Path j : jars) { rtClasses += indexJar(j, runtimeIdx); rtJars++; }
            } else { rtClasses += indexJar(p, runtimeIdx); rtJars++; }
        }

        List<String> targets = new ArrayList<>();
        for (String name : new java.util.TreeSet<>(pluginIdx.keySet()))
            for (String p : pkgs) if (name.startsWith(p + "/")) { targets.add(name); break; }
        for (String t : targets) scan(pluginIdx.get(t).read());

        // resolve unique refs
        Map<String, List<Object[]>> badByOwner = new TreeMap<>();
        int badUnique = 0; long badSites = 0;
        Map<String, Integer> byCategory = new TreeMap<>();
        for (Ref r : uniqueRefs.values()) {
            String[] res = resolve(r);
            if (res == null) continue;
            badUnique++;
            Map<String, Integer> s = sites.get(r.key);
            for (int c : s.values()) badSites += c;
            byCategory.merge(res[0], 1, Integer::sum);
            badByOwner.computeIfAbsent(r.owner, k -> new ArrayList<>()).add(new Object[]{r, res, s});
        }

        StringBuilder sb = new StringBuilder();
        sb.append("== linkcheck report: ").append(label).append(" ==\n");
        sb.append("plugin jar : ").append(pj.toAbsolutePath()).append(" (").append(Files.size(pj)).append(" bytes, mtime ")
          .append(Files.getLastModifiedTime(pj)).append(", ").append(pluginClasses).append(" classes)\n");
        sb.append("runtime    : ").append(String.join(" + ", runtimes)).append(" (").append(rtJars).append(" jars, ")
          .append(rtClasses).append(" classes)\n");
        sb.append("packages   : ").append(String.join(", ", pkgs)).append('\n');
        sb.append("classes scanned          : ").append(classesScanned).append('\n');
        sb.append("reference sites checked  : ").append(totalSites).append('\n');
        sb.append("unique references checked: ").append(uniqueRefs.size()).append('\n');
        sb.append("UNRESOLVED unique refs   : ").append(badUnique).append(" (").append(badSites).append(" sites) in ")
          .append(badByOwner.size()).append(" owners ").append(byCategory).append('\n');
        sb.append("elapsed ms               : ").append(System.currentTimeMillis() - t0).append("\n\n");

        if (badByOwner.isEmpty()) sb.append("(no unresolved references)\n");
        for (Map.Entry<String, List<Object[]>> e : badByOwner.entrySet()) {
            sb.append("OWNER ").append(e.getKey()).append('\n');
            // sort: class refs first, then by member
            List<Object[]> list = e.getValue();
            list.sort((a, b) -> ((Ref) a[0]).key.compareTo(((Ref) b[0]).key));
            for (Object[] o : list) {
                Ref r = (Ref) o[0];
                String[] res = (String[]) o[1];
                @SuppressWarnings("unchecked") Map<String, Integer> s = (Map<String, Integer>) o[2];
                if (r.kind.equals("CLASS")) sb.append("  [").append(res[0]).append("] type reference: ").append(res[1]).append('\n');
                else sb.append("  [").append(res[0]).append("] ").append(r.kind).append(' ').append(r.name).append(' ')
                       .append(r.desc).append("  -- ").append(res[1]).append('\n');
                List<String> keys = new ArrayList<>(s.keySet());
                Collections.sort(keys);
                for (String k : keys) {
                    sb.append("      <- ").append(k);
                    if (s.get(k) > 1) sb.append("  x").append(s.get(k));
                    sb.append('\n');
                }
            }
            sb.append('\n');
        }

        Files.writeString(Paths.get(out), sb.toString(), StandardCharsets.UTF_8);
        // console summary (short)
        System.out.println("[" + label + "] classes=" + classesScanned + " sites=" + totalSites + " unique=" + uniqueRefs.size()
                + " UNRESOLVED=" + badUnique + " (" + badSites + " sites, " + badByOwner.size() + " owners) " + byCategory
                + " -> " + out);
        for (JarFile j : openJars) try { j.close(); } catch (IOException ignored) {}
        System.exit(badUnique == 0 ? 0 : 1);
    }
}
