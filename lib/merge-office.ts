import JSZip from "jszip";

const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const wordNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const types = "[Content_Types].xml";
const all = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS("*", name));
const attr = (node: Element, name: string) => node.getAttribute(name) || "";
const relPath = (path: string) => path.replace(/([^/]+)$/, "_rels/$1.rels");
const xml = (node: Node) => new XMLSerializer().serializeToString(node);
async function read(zip: JSZip, path: string) {
  const text = await zip.file(path)?.async("string");
  if (!text || /<!DOCTYPE|<!ENTITY/i.test(text)) throw Error("Missing or invalid Office part: " + path);
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw Error("Malformed Office XML in " + path);
  return doc;
}

// Give each source a private part tree. Absolute package targets keep links
// valid even when slides refer back to a shared layout or to each other.
export async function mergeOffice(files: File[], word: boolean) {
  const main = word ? "word/document.xml" : "ppt/presentation.xml";
  const out = await JSZip.loadAsync(files[0]);
  const base = await read(out, main);
  const rels = await read(out, relPath(main));
  const content = await read(out, types);
  let nextId = 0;
  function attach(rel: Element, target: string) {
    const copy = rel.cloneNode() as Element;
    let id: string;
    do { id = "gt" + ++nextId; } while (all(rels,"Relationship").some(r => attr(r,"Id") === id));
    copy.setAttribute("Id",id);
    copy.setAttribute("Target",target);
    rels.documentElement.appendChild(copy);
    return id;
  }
  for (let index = 1; index < files.length; index++) {
    const source = await JSZip.loadAsync(files[index]);
    const doc = await read(source,main);
    const srcTypes = await read(source,types);
    const links = await read(source,relPath(main));
    const prefix = "gt" + index + "_";
    const folder = (word ? "word/" : "ppt/") + crypto.randomUUID() + "/";
    const copied = new Map([[main,main]]);
    function addType(path: string, dest: string) {
      const type = all(srcTypes,"Override").find(t => attr(t,"PartName") === "/"+path)
        || all(srcTypes,"Default").find(t => attr(t,"Extension") === path.split(".").pop());
      if (!type) throw Error("Missing content type for " + path);
      const entry = content.createElementNS(content.documentElement.namespaceURI,"Override");
      entry.setAttribute("PartName","/"+dest);
      entry.setAttribute("ContentType",attr(type,"ContentType"));
      content.documentElement.appendChild(entry);
    }
    async function target(rel: Element, owner: string): Promise<string> {
      const value = attr(rel,"Target");
      if (/vbaProject|activeX/i.test(attr(rel,"Type"))) throw Error("Active content is unsupported.");
      if (attr(rel,"TargetMode") === "External") {
        if (!/^https?:|^mailto:/i.test(value)) throw Error("Unsupported external file link.");
        return value;
      }
      const url = new URL(value,"https://package.invalid/"+owner);
      if (url.origin !== "https://package.invalid") throw Error("Invalid package link.");
      const path = url.pathname.slice(1);
      const existing = copied.get(path);
      if (existing) return "/"+existing+url.hash;
      const part = source.file(path);
      if (!part) throw Error("Broken Office link to "+path);
      const dest = folder+path;
      copied.set(path,dest);
      addType(path,dest);
      out.file(dest,await part.async("uint8array"));
      if (source.file(relPath(path))) {
        const children = await read(source,relPath(path));
        for (const child of all(children,"Relationship")) child.setAttribute("Target",await target(child,path));
        out.file(relPath(dest),xml(children));
      }
      return "/"+dest+url.hash;
    }
    const ids = new Map<string,string>();
    async function remap(root: Element) {
      for (const el of [root,...all(root,"*")]) for (const a of Array.from(el.attributes)) {
        if (a.namespaceURI !== relationships) continue;
        const old = a.value;
        if (!ids.has(old)) {
          const rel = all(links,"Relationship").find(r => attr(r,"Id") === old);
          if (!rel) throw Error("Broken Office relationship.");
          ids.set(old,attach(rel,await target(rel,main)));
        }
        a.value = ids.get(old)!;
      }
    }
    if (!word) {
      for (const dimension of ["cx","cy"]) {
        if (attr(all(doc,"sldSz")[0],dimension) !== attr(all(base,"sldSz")[0],dimension))
          throw Error("Use presentations with matching slide dimensions.");
      }
      for (const tag of ["sldMasterId","sldId"]) {
        const list = all(base,tag+"Lst")[0];
        if (!list) throw Error("Start with a presentation containing slides.");
        let id = all(base,tag).reduce((n,e)=>Math.max(n,Number(attr(e,"id"))),tag==="sldId"?255:2147483647);
        for (const item of Array.from(all(doc,tag+"Lst")[0]?.children || [])) {
          await remap(item);
          item.setAttribute("id",String(++id));
          list.appendChild(item);
        }
      }
      continue;
    }
    const body = all(doc,"body")[0];
    const first = all(base,"body")[0];
    if (!body || !first) throw Error("Unsupported Word document.");
    if (["footnoteReference","endnoteReference","commentReference"].some(tag=>all(body,tag).length))
      throw Error("Remove comments and footnotes or endnotes before merging.");
    await remap(body);
    const roots = [body];
    const parts = [];
    for (const part of ["styles","numbering"]) {
      const path = "word/"+part+".xml";
      if (!source.file(path)) continue;
      const src = await read(source,path);
      roots.push(src.documentElement);
      let dst;
      if (out.file(path)) dst = await read(out,path);
      else {
        dst = src.cloneNode(true) as Document;
        dst.documentElement.replaceChildren();
        const rel = all(links,"Relationship").find(r=>attr(r,"Type").endsWith("/"+part));
        if (!rel) throw Error("Missing "+part+" link.");
        attach(rel,"/"+path);
        addType(path,path);
      }
      parts.push({src,dst,path});
    }
    for (const {src,dst} of parts) {
      for (const tag of ["style","abstractNum","num"]) {
        const key = tag+"Id";
        let count = all(dst,tag).reduce((n,e)=>Math.max(n,Number(e.getAttributeNS(wordNS,key))),0);
        const mapping = new Map<string,string>();
        for (const node of all(src,tag)) {
          const old = node.getAttributeNS(wordNS,key)!;
          const id = tag==="style" ? prefix+old : String(++count);
          mapping.set(old,id);
          node.setAttributeNS(wordNS,"w:"+key,id);
          node.removeAttributeNS(wordNS,"default");
        }
        const refs = tag==="style" ? ["pStyle","rStyle","tblStyle","basedOn","next","link","styleLink","numStyleLink"] : [key];
        for (const root of roots) for (const ref of refs) for (const el of all(root,ref)) {
          const id = mapping.get(el.getAttributeNS(wordNS,"val")!);
          if (id) el.setAttributeNS(wordNS,"w:val",id);
        }
      }
    }
    for (const {src,dst,path} of parts) {
      for (const el of Array.from(src.documentElement.children)) {
        if (el.localName==="abstractNum") dst.documentElement.insertBefore(el,all(dst,"num")[0] || null);
        else if (["style","num"].includes(el.localName)) dst.documentElement.appendChild(el);
      }
      out.file(path,xml(dst));
    }
    let drawing = all(first,"docPr").reduce((n,e)=>Math.max(n,Number(attr(e,"id"))),0);
    for (const el of all(body,"docPr")) el.setAttribute("id",String(++drawing));
    const section = first.lastElementChild;
    const paragraph = base.createElementNS(wordNS,"w:p");
    const props = base.createElementNS(wordNS,"w:pPr");
    paragraph.appendChild(props);
    if (section?.localName==="sectPr") props.appendChild(section);
    else props.appendChild(base.createElementNS(wordNS,"w:sectPr"));
    first.appendChild(paragraph); for (const node of Array.from(body.children)) first.appendChild(node);
  }
  if (!word && out.file("docProps/app.xml")) {
    const props = await read(out,"docProps/app.xml");
    const slides = all(props,"Slides")[0];
    if (slides) slides.textContent = String(all(base,"sldIdLst")[0].childElementCount);
    out.file("docProps/app.xml",xml(props));
  }
  out.file(main,xml(base)).file(relPath(main),xml(rels)).file(types,xml(content));
  return out.generateAsync({type:"uint8array",compression:"DEFLATE",compressionOptions:{level:1}});
}
