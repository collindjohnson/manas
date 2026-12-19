import { PdfExtractor } from "../sources/extractors";

// PDFKit decodes compressed streams, fonts and page order locally. Pass bytes
// through stdin and never interpolate file content into executable source.
const program = `
ObjC.import("Foundation");
ObjC.import("PDFKit");
function run(){
 const bytes=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
 const pdf=$.PDFDocument.alloc.initWithData(bytes);
 if(!pdf || pdf.isLocked || !pdf.allowsCopying || !pdf.pageCount || pdf.pageCount>3000) return "";
 let text="";
 for(let n=0;n<pdf.pageCount;n++){
  const page=ObjC.unwrap(pdf.pageAtIndex(n).string);
  if(page && page.trim())text+="## Page "+(n+1)+"\\n"+page.trim()+"\\n\\n";
  if(text.length>12000000)return "";
 }
 return text;
}`;
export async function pdfText(bytes: Uint8Array) {
  if (process.platform !== "darwin") {
    const doc = await new PdfExtractor().extract({ path: "file.pdf", bytes });
    return doc.markdown.replace(/^# [^\n]+\n+/, "").trim();
  }
  const child = Bun.spawn(
    ["/usr/bin/osascript", "-l", "JavaScript", "-e", program],
    {
      stdin: new Blob([new Uint8Array(bytes)]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 30000,
    },
  );
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) return "";
  return text.trim();
}
