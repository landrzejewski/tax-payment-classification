import fs from 'fs/promises';
import path from 'path';
import { Ollama } from 'ollama';
import pdfParse from 'pdf-parse';

const PDF_DIRECTORY = './pdfs';
const OLLAMA_MODEL = 'qwen3:0.6b';
const ZUS_DIRECTORY = path.join(PDF_DIRECTORY, 'ZUS');
const ollama = new Ollama({ host: 'http://localhost:11434' });

async function parseOllamaJSON(response) {
  let jsonText = response.response.trim();
  jsonText = jsonText.replace(/```json\s*/g, '').replace(/```\s*/g, '');
  const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    jsonText = jsonMatch[0];
  }
  return JSON.parse(jsonText);
}

async function callOllama(prompt) {
  const response = await ollama.generate({
    model: OLLAMA_MODEL,
    prompt,
    stream: false,
    options: { temperature: 0.1 }
  });
  return parseOllamaJSON(response);
}

async function readPDF(filePath) {
    console.log(`Odczyt pliku PDF: ${filePath}`);
  try {
    const dataBuffer = await fs.readFile(filePath);
    const data = await pdfParse(dataBuffer);
    return { fullText: data.text };
  } catch (error) {
    return null;
  }
}

async function isPaymentDocument(fullText) {
  const prompt = `
Analizujesz dokument PDF. Twoim zadaniem jest określić czy to jest dokument przelewu/płatności.

Treść dokumentu (fragment):
${fullText.substring(0, 1500)}

Odpowiedz TYLKO w formacie JSON bez żadnego dodatkowego tekstu:
{
  "jest_przelewem": true lub false
}

Zasady:
- Zwróć true jeśli dokument zawiera informacje o przelewie, płatności, transakcji bankowej
- Szukaj słów kluczowych: "przelew", "płatność", "z rachunku", "na rachunek", "tytuł", "kwota"
- Zwróć false jeśli to inny typ dokumentu (faktura bez potwierdzenia przelewu, umowa, itp.)

Odpowiedź (tylko JSON):`;

  try {
    const result = await callOllama(prompt);
    return result.jest_przelewem === true;
  } catch (error) {
    return false;
  }
}

function matchPatterns(text, patterns) {
  return patterns.some(pattern => pattern.test(text));
}

function analyzeDocumentTypeWithRegex(fullText) {
  const normalizedText = fullText.toLowerCase().replace(/\s+/g, ' ');
  const titleMatch = normalizedText.match(/tytuł[:\s]+([^\n]{10,300})/i);
  if (!titleMatch) return null;

  const title = titleMatch[1];
  const patterns = {
    ZUS: [/składk[ia]\s+zus/i, /składk[ia]\s+na\s+ubezpieczeni/i, /zus\s+za\s+\d/i, /na\s+rachunek\s+zus/i, /zakład\s+ubezpieczeń/i],
    VAT: [/podatek\s+vat/i, /vat-7/i, /vat-8/i, /\bvat\b/i, /podatek\s+od\s+towarów\s+i\s+usług/i],
    PODATEK_DOCHODOWY: [/zał\.\s+na\s+pod\.\s+doch/i, /zaliczka\s+na\s+podatek\s+dochodow/i, /podatek\s+dochodow/i, /\bpit\b/i, /pit-\d+/i, /sfp\/pit/i]
  };

  for (const [type, regexList] of Object.entries(patterns)) {
    if (matchPatterns(title, regexList)) {
      let podtyp = null;
      if (type === 'PODATEK_DOCHODOWY') {
        const wynajemPatterns = [/najem/i, /wynajem/i, /najm/i, /prywatnego/i, /od\s+najmu/i];
        if (matchPatterns(title, wynajemPatterns)) {
          podtyp = 'wynajem';
        }
      }
      return { typ: type, podtyp };
    }
  }
  return null;
}

async function analyzeDocumentTypeWithOllama(fullText) {
  const prompt = `
Analizujesz dokument przelewu. Twoim zadaniem jest znaleźć pole "Tytuł:" lub "Tytuł płatności:" i na jego podstawie rozpoznać typ płatności.

Treść dokumentu:
${fullText.substring(0, 2000)}

Odpowiedz TYLKO w formacie JSON bez żadnego dodatkowego tekstu:
{
  "typ": "jedna z wartości: ZUS, VAT, PODATEK_DOCHODOWY lub NIEROZPOZNANY",
  "podtyp": "dla PODATEK_DOCHODOWY: 'wynajem' jeśli dotyczy najmu/wynajmu, w przeciwnym razie null"
}

Zasady rozpoznawania (TYLKO NA PODSTAWIE POLA "Tytuł:" w dokumencie):
- ZUS: jeśli w tytule przelewu znajduje się "składki ZUS", "składka ZUS", "ZUS", "ubezpieczenia społeczne"
- VAT: jeśli w tytule przelewu znajduje się "Podatek VAT", "VAT", "VAT-7", "podatek od towarów i usług"
- PODATEK_DOCHODOWY: jeśli w tytule przelewu znajduje się "Zał. na pod. doch.", "zaliczka na podatek dochodowy", "podatek dochodowy", "PIT"
  - Jeśli dodatkowo w tytule jest "najem", "wynajem", "najmu" - ustaw podtyp na "wynajem"
- NIEROZPOZNANY: jeśli nie pasuje do żadnej z powyższych kategorii

WAŻNE: Szukaj pola które zaczyna się od "Tytuł:" - to jest tytuł przelewu, nie nagłówek dokumentu!

Odpowiedź (tylko JSON):`;

  try {
    const result = await callOllama(prompt);
    return { typ: result.typ, podtyp: result.podtyp };
  } catch (error) {
    return { typ: 'NIEROZPOZNANY', podtyp: null };
  }
}

async function analyzeDocumentType(fullText) {
  const regexResult = analyzeDocumentTypeWithRegex(fullText);
  return regexResult || await analyzeDocumentTypeWithOllama(fullText);
}

function normalizeDate(dateStr) {
  if (/^\d{4}[-./]\d{2}[-./]\d{2}$/.test(dateStr)) {
    return dateStr.replace(/[./]/g, '-');
  }
  if (/^\d{2}[-./]\d{2}[-./]\d{4}$/.test(dateStr)) {
    const parts = dateStr.split(/[-./]/);
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return null;
}

function tryMatchDate(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const normalized = normalizeDate(match[1]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function findPaymentDateWithRegex(fullText) {
  const normalizedText = fullText.replace(/\s+/g, ' ');
  const datePatternGroups = [
    [/data\s+księgowania[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i, /data\s+ksiegowania[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i, /data\s+księgowania[:\s]+(\d{2}[-./]\d{2}[-./]\d{4})/i],
    [/data\s+operacji[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i, /data\s+operacji[:\s]+(\d{2}[-./]\d{2}[-./]\d{4})/i],
    [/termin\s+płatności[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i, /termin\s+platnosci[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i, /płatne\s+do[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i, /platne\s+do[:\s]+(\d{4}[-./]\d{2}[-./]\d{2})/i]
  ];

  for (const patterns of datePatternGroups) {
    const result = tryMatchDate(normalizedText, patterns);
    if (result) return result;
  }
  return null;
}

async function findPaymentDateWithOllama(fullText) {
  const prompt = `
Analizujesz treść dokumentu finansowego. Twoim zadaniem jest znaleźć datę płatności.

PRIORYTET:
1. Data księgowania (najważniejsza)
2. Data operacji
3. Termin płatności

Treść dokumentu (fragment):
${fullText.substring(0, 2000)}

Odpowiedz TYLKO w formacie JSON bez żadnego dodatkowego tekstu:
{
  "data_platnosci": "data w formacie YYYY-MM-DD lub null jeśli nie znaleziono"
}

Zasady:
- PRIORYTETOWO szukaj "data księgowania" lub "data ksiegowania"
- Jeśli nie ma, szukaj "data operacji"
- Jeśli nie ma, szukaj "termin płatności", "płatne do", "zapłać do"
- Daty mogą być w formatach: DD-MM-YYYY, DD.MM.YYYY, YYYY-MM-DD, DD/MM/YYYY
- Zwróć datę w formacie YYYY-MM-DD

Odpowiedź (tylko JSON):`;

  try {
    const result = await callOllama(prompt);
    return result.data_platnosci;
  } catch (error) {
    return null;
  }
}

async function findPaymentDate(fullText) {
  const regexDate = findPaymentDateWithRegex(fullText);
  return regexDate || await findPaymentDateWithOllama(fullText);
}

function generateNewFileName(typ, podtyp, dataPlatnosci) {
  if (!dataPlatnosci) {
    return null;
  }
  const datePart = dataPlatnosci.replace(/-/g, '.');
  switch (typ) {
    case 'ZUS':
      return `${datePart}.pdf`;
    case 'VAT':
      return `Podatek Vat ${datePart}.pdf`;
    case 'PODATEK_DOCHODOWY':
      if (podtyp === 'wynajem') {
        return `Podatek dochodowy ${datePart}_wynajem.pdf`;
      }
      return `Podatek dochodowy ${datePart}.pdf`;
    default:
      return null;
  }
}

async function moveAndRenameFile(oldPath, newFileName, targetDir = PDF_DIRECTORY) {
  try {
    await fs.mkdir(targetDir, { recursive: true });
    const newPath = path.join(targetDir, newFileName);
    try {
      await fs.access(newPath);
      return false;
    } catch {}
    await fs.rename(oldPath, newPath);
    return true;
  } catch (error) {
    return false;
  }
}

async function processAllPDFs() {
  try {
    await fs.access(PDF_DIRECTORY);
  } catch {
    console.error(`Katalog ${PDF_DIRECTORY} nie istnieje!`);
    return;
  }

  const files = await fs.readdir(PDF_DIRECTORY);
  const pdfFiles = files.filter(file => file.toLowerCase().endsWith('.pdf') && !file.startsWith('.'));

  if (pdfFiles.length === 0) {
    console.log('Nie znaleziono plików PDF w katalogu.');
    return;
  }

  let stats = { processed: 0, renamed: 0, unchanged: 0, skipped: 0, errors: 0 };

  for (const fileName of pdfFiles) {
    const filePath = path.join(PDF_DIRECTORY, fileName);
    const pdfData = await readPDF(filePath);

    if (!pdfData) {
      stats.errors++;
      continue;
    }

    const isPayment = await isPaymentDocument(pdfData.fullText);
    if (!isPayment) {
      stats.skipped++;
      stats.processed++;
      continue;
    }

    const { typ, podtyp } = await analyzeDocumentType(pdfData.fullText);
    const dataPlatnosci = await findPaymentDate(pdfData.fullText);
    const newFileName = generateNewFileName(typ, podtyp, dataPlatnosci);

    if (!newFileName) {
      stats.unchanged++;
    } else {
      const targetDir = typ === 'ZUS' ? ZUS_DIRECTORY : PDF_DIRECTORY;
      const success = await moveAndRenameFile(filePath, newFileName, targetDir);
      stats[success ? 'renamed' : 'unchanged']++;
    }
    stats.processed++;
  }

  console.log('\n' + '='.repeat(50));
  console.log('PODSUMOWANIE');
  console.log('='.repeat(50));
  console.log(`Przetworzone pliki: ${stats.processed}`);
  console.log(`Przemianowane: ${stats.renamed}`);
  console.log(`Pominięte (nie-przelewy): ${stats.skipped}`);
  console.log(`Bez zmian: ${stats.unchanged} (nierozpoznane lub duplikaty)`);
  console.log(`Błędy odczytu: ${stats.errors}`);
  console.log('='.repeat(50));
}

processAllPDFs().catch(console.error);