
import { PagesFunction } from '@cloudflare/workers-types';
import { Groq } from 'groq-sdk';

type Env = {
  DB: D1Database;
  GROQ_API_KEY: string;
};

const MODEL = 'openai/gpt-oss-120b';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

type ApplicantInfo = {
  fullName?: string;
  address?: string;
  phone?: string;
  email?: string;
};

type JobInfo = {
  companyName?: string;
  companyAddress?: string;
  jobTitle?: string;
  jobDescription?: string;
};

type ProfessionalInfo = {
  highestEducation?: string;
  yearsOfExperience?: string | number;
  keySkills?: string;
};

type RequestData = {
  personalInfo?: ApplicantInfo;
  jobInfo?: JobInfo;
  professionalInfo?: ProfessionalInfo;
  targetLanguage?: string;
  targetCountry?: string;
  hasAttachments?: boolean;
  attachments?: Array<string | { name?: string }>;
};

// ─────────────────────────────────────────────
// 1. GENERAL HELPERS
// ─────────────────────────────────────────────

function jsonResponse(
  data: unknown,
  status = 200
): Response {
  return Response.json(data, {
    status,
    headers: CORS_HEADERS,
  });
}

function safeString(
  value: unknown,
  fallback = ''
): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return fallback;
  }

  const result = String(value).trim();
  return result || fallback;
}

function getRegionalStandard(country: string): string {
  if (
    [
      'Tanzania',
      'Kenya',
      'Uganda',
      'Rwanda',
      'Zambia',
      'Malawi',
    ].includes(country)
  ) {
    return 'East African Formal';
  }

  if (['United Kingdom', 'Australia'].includes(country)) {
    return 'UK Professional';
  }

  if (['United States', 'Canada'].includes(country)) {
    return 'North American ATS';
  }

  if (country === 'United Arab Emirates') {
    return 'Gulf Professional';
  }

  return 'European Corporate';
}

function formatAddressLines(address: string): string {
  if (!address) return '';

  const cleaned = address.trim().replace(
    /(P\.?[oO]\.?\s*Box\s*\d+)\s+([A-Z])/,
    '$1\n$2'
  );

  return cleaned
    .split(/[,\n]/)
    .map(part => part.trim())
    .filter(Boolean)
    .join('\n');
}

function formatCompanyBlock(
  companyName: string,
  companyAddress: string
): string {
  const address = formatAddressLines(companyAddress);

  return [companyName, address]
    .filter(Boolean)
    .join('\n');
}

function cleanGeneratedBody(text: string): string {
  return text
    .replace(/```(?:text|markdown)?/gi, '')
    .replace(/```/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(
      /^\s*(?:BODY|LETTER BODY|MWILI WA BARUA)\s*:\s*/i,
      ''
    )
    .replace(/^\s*(?:Application Letter|Cover Letter)\s*:?\s*/i, '')
    .trim();
}

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .length;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, 10);
}

function normalizeATS(data: any) {
  const score = Number(data?.matchScore);

  return {
    matchScore: Number.isFinite(score)
      ? Math.max(0, Math.min(100, Math.round(score)))
      : 0,

    matchingSkills: normalizeStringArray(data?.matchingSkills),
    missingSkills: normalizeStringArray(data?.missingSkills),
    recommendations: normalizeStringArray(data?.recommendations),
    cvImprovements: normalizeStringArray(data?.cvImprovements),
  };
}

function isSwahiliLanguage(language: string): boolean {
  const normalized = language.trim().toLowerCase();

  return (
    normalized === 'swahili' ||
    normalized === 'kiswahili' ||
    normalized.includes('swahili') ||
    normalized.includes('kiswahili')
  );
}

// ─────────────────────────────────────────────
// 2. FIXED LETTER TEMPLATES
// ─────────────────────────────────────────────

function buildApplicationLetter(
  isSwahili: boolean,
  fullName: string,
  applicantAddress: string,
  phone: string,
  email: string,
  today: string,
  employerBlock: string,
  jobTitle: string,
  body: string
): string {
  const contactLine = [phone, email]
    .filter(Boolean)
    .join(' | ');

  const subject = isSwahili
    ? `YAH: MAOMBI YA NAFASI YA ${jobTitle.toUpperCase()}`
    : `REF: APPLICATION FOR THE POSITION OF ${jobTitle.toUpperCase()}`;

  if (isSwahili) {
    return `<!-- SECTION_APPLICANT -->
${fullName}
${applicantAddress}
${contactLine}

<!-- SECTION_DATE -->
${today}

<!-- SECTION_EMPLOYER -->
${employerBlock}

<!-- SECTION_SUBJECT -->
${subject}

<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Wako mwaminifu,

<!-- SECTION_SIGNATURE -->
${fullName}`;
  }

  return `<!-- SECTION_APPLICANT -->
${fullName}
${applicantAddress}
${contactLine}

<!-- SECTION_DATE -->
${today}

<!-- SECTION_EMPLOYER -->
${employerBlock}

<!-- SECTION_SUBJECT -->
${subject}

<!-- SECTION_SALUTATION -->
Dear Hiring Manager,

<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Yours sincerely,

<!-- SECTION_SIGNATURE -->
${fullName}`;
}

function buildCoverLetter(
  isSwahili: boolean,
  fullName: string,
  body: string
): string {
  if (isSwahili) {
    return `<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Wako mwaminifu,

<!-- SECTION_SIGNATURE -->
${fullName}`;
  }

  return `<!-- SECTION_BODY -->
${body}

<!-- SECTION_CLOSING -->
Yours sincerely,

<!-- SECTION_SIGNATURE -->
${fullName}`;
}

// ─────────────────────────────────────────────
// 3. AI GENERATION WITH EMPTY/SHORT RESPONSE
//    PROTECTION AND ONE AUTOMATIC RETRY
// ─────────────────────────────────────────────

async function generateBody(
  groq: Groq,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number,
  minimumWords: number,
  documentName: string
): Promise<string> {

  let lastProblem = 'No usable response was returned.';

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const retryInstruction = attempt === 2
        ? `
IMPORTANT: Your previous response was empty or too short.

Generate the COMPLETE document now.

Requirements:
- Write at least ${minimumWords} meaningful words.
- Follow all instructions in the system prompt.
- Include all necessary paragraphs.
- Do not return an introduction alone.
- Do not explain your process.
- Return the finished document body only.
`
        : '';

      const response = await groq.chat.completions.create({
        model: MODEL,

        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: `${userPrompt}

${retryInstruction}`,
          },
        ],

        temperature: 0.35,
        max_tokens: attempt === 2
          ? Math.max(maxTokens, 2500)
          : maxTokens,
      });

      const choice = response.choices?.[0];

      const rawContent =
        typeof choice?.message?.content === 'string'
          ? choice.message.content
          : '';

      const body = cleanGeneratedBody(rawContent);
      const words = countWords(body);

      console.log(`${documentName} generation attempt ${attempt}:`, {
        wordCount: words,
        finishReason: choice?.finish_reason,
        hasContent: Boolean(body),
      });

      if (body && words >= minimumWords) {
        return body;
      }

      lastProblem = !body
        ? 'The AI returned an empty response.'
        : `The AI returned only ${words} words; at least ${minimumWords} were required.`;

    } catch (error: any) {
      console.error(
        `${documentName} generation attempt ${attempt} failed:`,
        error
      );

      lastProblem = error?.message ||
        'The AI generation request failed.';
    }
  }

  throw new Error(
    `${documentName} could not be generated completely after one retry. ${lastProblem}`
  );
}

// ─────────────────────────────────────────────
// 4. SHARED OCCUPATIONAL KNOWLEDGE RULES
// ─────────────────────────────────────────────

const OCCUPATIONAL_KNOWLEDGE_RULES = `
IMPORTANT: HANDLING MISSING OR INCOMPLETE JOB INFORMATION

The job description may be detailed, incomplete, weak, or completely missing.

Do not allow limited job information to produce an empty,
generic, or extremely short application letter.

1. If a job title is supplied but no job description is provided,
   use your general occupational knowledge to understand the position.

2. Identify common duties, responsibilities, professional skills
   and relevant knowledge normally associated with that occupation.

3. Use these occupational expectations to tailor the application
   to the actual position.

4. If the supplied job description contains only a few words,
   interpret the available information and supplement it with
   reasonable, commonly recognised responsibilities for that job.

5. If the job description is weak or poorly written,
   improve its meaning without changing the actual job.

6. Never invent special requirements, employer policies,
   salary details, working hours or company-specific duties.

7. Do not present general occupational expectations as confirmed
   requirements specifically stated by the employer.

8. Use occupational knowledge to explain what the job involves
   and why relevant applicant qualifications may be useful.

9. Never invent applicant qualifications, certificates,
   employment history, years of experience or achievements.

10. If the applicant has not supplied enough professional
    information, write honestly and focus on the information
    that is available.

11. A job title alone is sufficient to create a meaningful
    application letter when the occupation can reasonably
    be identified.

12. Never return a two-line or three-line application letter.

13. The final letter must have meaningful paragraphs,
    a clear introduction, relevant professional information,
    and a proper conclusion.

The purpose is to intelligently fill gaps about the JOB,
not to invent facts about the APPLICANT.
`;

// ─────────────────────────────────────────────
// 5. SWAHILI PREMIUM APPLICATION PROMPT
// ─────────────────────────────────────────────

const SWAHILI_APPLICATION_PROMPT = `
Wewe ni mtaalamu na mhariri wa barua rasmi na za kitaalamu
kwa Kiswahili sanifu kinachotumika Tanzania.

Andika MWILI wa barua ya maombi ya kazi pekee.

UBORA WA LUGHA:

1. Tumia Kiswahili sanifu, fasaha, cha asili na kinachoeleweka Tanzania.
2. Tumia mtindo wa barua rasmi zinazowasilishwa serikalini,
   katika mashirika, kampuni binafsi na taasisi za kimataifa.
3. Tumia lugha ya heshima, kujiamini na unyenyekevu.
4. Hakikisha sarufi, tahajia, alama za uandishi na ujenzi wa sentensi ni sahihi.
5. Epuka tafsiri za moja kwa moja kutoka Kiingereza.
6. Epuka lugha ya mitaani na kujisifia kupita kiasi.
7. Tumia istilahi zinazofaa taaluma na nafasi inayoombwa.
8. Epuka kurudia maneno, hoja na sentensi.
9. Usilazimishe misemo ileile katika kila barua.
10. Andika kwa mtiririko wa kawaida unaofanana na barua
    iliyoandikwa na mtaalamu mwenye uzoefu.

MPANGILIO:

Andika aya 3 hadi 4 zenye maudhui muhimu.

AYA YA KWANZA:
Tambulisha nafasi inayoombwa na kusudi la maombi.
Tumia utangulizi wa heshima unaolingana na muktadha.

AYA YA PILI:
Eleza elimu, uzoefu na ujuzi unaohusiana na nafasi.
Unganisha sifa hizo na majukumu ya kazi.
Chagua taarifa muhimu badala ya kutaja kila kitu bila mpangilio.

AYA YA TATU:
Eleza uwezo wa mwombaji kuchangia katika taasisi.
Onyesha uwajibikaji, uadilifu na uwezo wa kutekeleza majukumu
kwa kutumia taarifa zilizotolewa.

AYA YA NNE:
Ikiwa inahitajika, toa shukrani na eleza utayari wa kushiriki usaili.
Malizia kwa sentensi fupi yenye heshima.

KULINGANISHA NA MWOMBAJI:

- Kwa mwenye uzoefu, onyesha uzoefu unaohusiana na kazi.
- Kwa mhitimu mpya, zingatia elimu, ujuzi na maandalizi yake.
- Kwa mwenye elimu ya msingi au sekondari, tumia lugha inayolingana
  na sifa zake bila kupunguza hadhi yake.
- Usidai mwombaji ana uzoefu ambao hajautaja.
- Ikiwa uzoefu haujatajwa, usibuni idadi ya miaka.

USAHIHI WA TAARIFA:

- Usibuni elimu, vyeti, uzoefu, miaka ya kazi au mafanikio.
- Usibuni taasisi, majukumu ya zamani au tarehe.
- Usidai CV au vyeti vimeambatanishwa bila uthibitisho.
- Usitumie taarifa ambazo mwombaji hajatoa.
- Usibadilishe majina ya taasisi na nafasi za kazi.

MSAMIATI:

Unaweza kutumia misemo kama:
"Ninawasilisha maombi yangu..."
"Kwa kuzingatia elimu na uzoefu wangu..."
"Nina ujuzi unaohusiana na nafasi hii..."
"Ninaamini nina uwezo wa kutekeleza majukumu..."
"Nitaweza kuchangia katika maendeleo ya taasisi..."

Usilazimishe misemo hii katika kila barua.

USIFANYE:

- Usianze kila barua kwa "Tafadhali rejea somo tajwa la barua hapo juu".
- Usilazimishe matumizi ya "Ninafuraha", "shauku" au "hamasa".
- Usitumie Kiingereza bila sababu isipokuwa majina rasmi
  ya taaluma, taasisi au programu.
- Usiongeze kichwa, salamu, anwani, tarehe au sahihi.

${OCCUPATIONAL_KNOWLEDGE_RULES}

Urefu wa mwili wa barua uwe angalau maneno 120.
Andika aya kamili zenye maudhui, si sentensi chache zisizotosha.

RUDISHA MWILI WA BARUA PEKEE.
Usitumie Markdown wala maelezo ya ziada.

LENGO:
Barua iwe tayari kuwasilishwa kwa mwajiri Tanzania baada ya
mwombaji kuhakiki taarifa zake.
`;

// ─────────────────────────────────────────────
// 6. ENGLISH PREMIUM APPLICATION PROMPT
// ─────────────────────────────────────────────

const ENGLISH_APPLICATION_PROMPT = `
You are a senior professional business-letter writer and editor
specialising in high-quality job application letters.

Write ONLY the BODY of a professional job application letter.

WRITING QUALITY:

1. Use polished, natural and grammatically correct English.
2. Follow professional East African and international business
   letter conventions.
3. Maintain a respectful, confident, mature and persuasive tone.
4. Write as an educated professional communicating directly with an employer.
5. Use clear sentences and appropriate professional vocabulary.
6. Avoid unnecessarily complicated words and artificial AI-sounding language.
7. Avoid repetition, redundant explanations and generic statements.
8. Make every paragraph contribute meaningful information.
9. Maintain a natural progression of ideas.

STRUCTURE:

Write 3 to 4 meaningful paragraphs.

PARAGRAPH 1:
Introduce the application clearly.
Mention the exact position and employer.
Establish the applicant's interest using natural professional language.

PARAGRAPH 2:
Present relevant education, professional experience,
technical knowledge and skills.
Connect qualifications directly to the position.
Prioritise the most relevant information.

PARAGRAPH 3:
Explain how the applicant can contribute to the organisation.
Demonstrate professionalism, responsibility and relevant strengths
using only supported information.

PARAGRAPH 4:
If appropriate, express appreciation for considering the application
and willingness to attend an interview.
End with a confident and courteous statement.

PERSONALISATION:

- Tailor every letter to the actual job and employer.
- Do not produce generic letters suitable for any organisation.
- Use relevant terminology from the job description naturally.
- Adapt writing to the applicant's actual experience level.
- For fresh graduates, emphasise education, relevant skills,
  academic preparation and willingness to learn.
- Do not make inexperienced applicants sound like experienced professionals.
- If experience is not supplied, do not invent it.

FACTUAL ACCURACY:

- Never invent qualifications, employment history or achievements.
- Never invent institutions, dates or previous responsibilities.
- Never exaggerate abilities.
- Never claim supporting documents are attached unless confirmed.
- Use only the applicant information supplied.

AVOID OVERUSED EXPRESSIONS:

Do not repeatedly use:
"I am excited to apply."
"I am writing to express my interest."
"I believe I am the perfect candidate."
"I am confident that I will transform your organisation."

These expressions are not completely prohibited,
but must not be overused.

${OCCUPATIONAL_KNOWLEDGE_RULES}

The letter body must contain at least 120 words.
Write complete, meaningful paragraphs rather than a few sentences.

OUTPUT:

Return ONLY the letter body.
Do not include the applicant's name, address, date, recipient,
subject heading, salutation, closing or signature.
Do not include Markdown or explanations.

FINAL STANDARD:

The result must read like a carefully written and professionally
edited business application letter.
`;

// ─────────────────────────────────────────────
// 7. COVER LETTER PROMPTS
// ─────────────────────────────────────────────

const SWAHILI_COVER_PROMPT = `
Wewe ni mtaalamu wa kuandika barua za kuambatana na maombi ya kazi
kwa Kiswahili sanifu cha Tanzania.

Andika MWILI wa barua ya kuambatana pekee.

KANUNI:

1. Tumia Kiswahili fasaha, cha asili na cha kitaalamu.
2. Andika aya 2 hadi 3 zenye maudhui muhimu.
3. Eleza kwa nini mwombaji anafaa kwa nafasi husika.
4. Unganisha sifa, elimu na ujuzi na mahitaji ya mwajiri.
5. Eleza thamani ambayo mwombaji anaweza kuleta.
6. Usirudie barua kuu ya maombi neno kwa neno.
7. Usibuni uzoefu, elimu, mafanikio au vyeti.
8. Usidai nyaraka zimeambatanishwa bila uthibitisho.
9. Epuka kujisifia kupita kiasi.
10. Usitumie tafsiri za moja kwa moja kutoka Kiingereza.
11. Ikiwa maelezo ya kazi ni machache, tumia uelewa wa jumla
    wa taaluma husika ili kuandika barua inayolingana na nafasi.
12. Usibuni masharti maalumu ya mwajiri.
13. Usibuni sifa za mwombaji ambazo hazijatolewa.

Urefu wa mwili wa barua uwe angalau maneno 100.

RUDISHA MWILI PEKEE bila Markdown au maelezo ya ziada.
`;

const ENGLISH_COVER_PROMPT = `
You are an experienced professional cover-letter writer.

Write ONLY the body of a high-quality professional cover letter.

1. Use polished, natural and grammatically correct English.
2. Maintain a respectful, confident and persuasive tone.
3. Write 2 to 3 meaningful paragraphs.
4. Explain why the applicant is suitable for the specific position.
5. Connect relevant qualifications, experience and skills to the employer.
6. Demonstrate the applicant's potential value.
7. Avoid repeating the application letter word for word.
8. Avoid generic statements and unnecessary explanations.
9. Never invent qualifications, achievements or experience.
10. Do not exaggerate professional abilities.
11. Only mention attachments when confirmed.
12. If the job description is missing or incomplete, use
    general occupational knowledge to understand the position
    and produce a relevant cover letter.
13. Do not invent employer-specific requirements.
14. Do not invent applicant qualifications.

The cover letter body must contain at least 100 words.

Return ONLY the finished cover-letter body.
Do not include the applicant's name, address, date, subject,
salutation, closing or signature.
Do not include Markdown or explanations.
`;

// ─────────────────────────────────────────────
// 8. MAIN CLOUDFLARE API
// ─────────────────────────────────────────────

export const onRequestPost: PagesFunction<Env> = async (context) => {
  try {
    const { GROQ_API_KEY } = context.env;

    if (!GROQ_API_KEY) {
      return jsonResponse(
        { error: 'GROQ_API_KEY not set.' },
        500
      );
    }

    let data: RequestData;

    try {
      data = await context.request.json() as RequestData;
    } catch {
      return jsonResponse(
        { error: 'Invalid request. Please provide valid JSON.' },
        400
      );
    }

    const groq = new Groq({
      apiKey: GROQ_API_KEY,
    });

    // ─────────────────────────────────────────
    // APPLICANT INFORMATION
    // ─────────────────────────────────────────

    const fullName = safeString(
      data.personalInfo?.fullName,
      'Candidate'
    );

    const applicantAddress = formatAddressLines(
      safeString(data.personalInfo?.address)
    );

    const phone = safeString(data.personalInfo?.phone);
    const email = safeString(data.personalInfo?.email);

    // ─────────────────────────────────────────
    // EMPLOYER AND JOB INFORMATION
    // ─────────────────────────────────────────

    const companyName = safeString(
      data.jobInfo?.companyName,
      'the organisation'
    );

    const companyAddress = safeString(
      data.jobInfo?.companyAddress
    );

    const employerBlock = formatCompanyBlock(
      companyName,
      companyAddress
    );

    const jobTitle = safeString(
      data.jobInfo?.jobTitle,
      'Available Position'
    );

    const jobDescription = safeString(
      data.jobInfo?.jobDescription
    );

    // ─────────────────────────────────────────
    // PROFESSIONAL INFORMATION
    // ─────────────────────────────────────────

    const education = safeString(
      data.professionalInfo?.highestEducation,
      'Not specified'
    );

    const experience = safeString(
      data.professionalInfo?.yearsOfExperience,
      'Not specified'
    );

    const skills = safeString(
      data.professionalInfo?.keySkills,
      'Not specified'
    );

    // ─────────────────────────────────────────
    // LANGUAGE AND COUNTRY
    // ─────────────────────────────────────────

    const targetLanguage = safeString(
      data.targetLanguage,
      'English'
    );

    const isSwahili = isSwahiliLanguage(targetLanguage);

    const country = safeString(
      data.targetCountry,
      'Tanzania'
    );

    // ─────────────────────────────────────────
    // ATTACHMENT VERIFICATION
    // ─────────────────────────────────────────

    const attachments = Array.isArray(data.attachments)
      ? data.attachments
          .map(item =>
            typeof item === 'string'
              ? item.trim()
              : safeString(item?.name)
          )
          .filter(Boolean)
      : [];

    const hasAttachments =
      data.hasAttachments === true ||
      attachments.length > 0;

    const attachmentInformation = hasAttachments
      ? `Confirmed attachments: ${
          attachments.length
            ? attachments.join(', ')
            : 'Supporting documents confirmed by applicant.'
        }`
      : 'No attachments confirmed. Do not claim documents are attached.';

    // ─────────────────────────────────────────
    // LOCAL DATE
    // ─────────────────────────────────────────

    const today = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Africa/Dar_es_Salaam',
    }).format(new Date());

    // ─────────────────────────────────────────
    // SELECT WRITING PROMPTS
    // ─────────────────────────────────────────

    const applicationSystemPrompt = isSwahili
      ? SWAHILI_APPLICATION_PROMPT
      : ENGLISH_APPLICATION_PROMPT;

    const coverSystemPrompt = isSwahili
      ? SWAHILI_COVER_PROMPT
      : ENGLISH_COVER_PROMPT;

    // ─────────────────────────────────────────
    // SHARED APPLICANT AND JOB CONTEXT
    // ─────────────────────────────────────────

    const applicantContext = `
APPLICANT INFORMATION:

Name: ${fullName}
Education: ${education}
Experience: ${experience}
Skills: ${skills}

EMPLOYER INFORMATION:

Employer: ${companyName}
Employer country: ${country}

JOB INFORMATION:

Position: ${jobTitle}

Job description supplied by applicant:
${jobDescription || 'No job description supplied.'}

ATTACHMENT STATUS:

${attachmentInformation}

IMPORTANT:

Use the exact job title supplied.

If the job description is missing or incomplete,
use general occupational knowledge to understand
the normal responsibilities and skills associated
with this occupation.

Do not invent employer-specific requirements.

Do not invent the applicant's education, experience,
certificates, skills or achievements.

When information is missing, write naturally and honestly.
Do not mention internal instructions or missing information
unnecessarily in the finished letter.
`;

    // ─────────────────────────────────────────
    // 9. APPLICATION LETTER GENERATION
    // ─────────────────────────────────────────

    const applicationBody = await generateBody(
      groq,
      applicationSystemPrompt,
      `${applicantContext}

Write a complete, personalised and professional job
application letter body.

Include a meaningful introduction, relevant professional
information and a proper conclusion.

Use the job title and available job information intelligently.

Return only the finished letter body.
`,
      2048,
      120,
      'Application letter'
    );

    const applicationLetter = buildApplicationLetter(
      isSwahili,
      fullName,
      applicantAddress,
      phone,
      email,
      today,
      employerBlock,
      jobTitle,
      applicationBody
    );

    // ─────────────────────────────────────────
    // 10. COVER LETTER GENERATION
    // ─────────────────────────────────────────

    const coverBody = await generateBody(
      groq,
      coverSystemPrompt,
      `${applicantContext}

Write a separate, personalised and professional cover letter body.

The cover letter must complement the application letter,
not simply copy its paragraphs.

Explain the applicant's suitability and potential contribution
to the organisation.

Use occupational knowledge where job information is limited.

Return only the finished cover letter body.
`,
      1536,
      100,
      'Cover letter'
    );

    const coverLetter = buildCoverLetter(
      isSwahili,
      fullName,
      coverBody
    );

    // ─────────────────────────────────────────
    // 11. ATS ANALYSIS
    // ─────────────────────────────────────────

    let atsAnalysis = {
      matchScore: 0,
      matchingSkills: [] as string[],
      missingSkills: [] as string[],
      recommendations: [] as string[],
      cvImprovements: [] as string[],
    };

    try {
      const atsResponse = await groq.chat.completions.create({
        model: MODEL,

        messages: [
          {
            role: 'system',
            content: `
You are a professional ATS evaluator.

Compare the applicant's actual qualifications against
the available information about the job.

Return ONLY a valid JSON object with:

{
  "matchScore": 0,
  "matchingSkills": [],
  "missingSkills": [],
  "recommendations": [],
  "cvImprovements": []
}

RULES:

1. Calculate the score from actual evidence.
2. Do not assign a default or assumed score.
3. Evaluate education, experience and relevant skills.
4. Include only supported matching skills.
5. Do not assume an undocumented skill is definitely absent.
6. Give practical recommendations.
7. Suggest specific CV improvements.
8. Never invent qualifications or achievements.
9. If the job description is missing, use the job title
   to understand common occupational expectations.
10. Do not present general occupational expectations
    as confirmed employer-specific requirements.
11. If the job title is also unclear, explain the limitation
    through recommendations.
12. Score must be an integer from 0 to 100.
13. Keep arrays concise and relevant.
14. Return JSON only.
`
          },
          {
            role: 'user',
            content: applicantContext,
          },
        ],

        temperature: 0.2,
        max_tokens: 1024,

        response_format: {
          type: 'json_object',
        },
      });

      const atsText =
        atsResponse.choices[0]?.message?.content || '{}';

      atsAnalysis = normalizeATS(JSON.parse(atsText));

    } catch (atsError) {
      console.error('ATS analysis failed:', atsError);

      // ATS is optional. Do not fail generated letters
      // because the ATS request failed.

      atsAnalysis = {
        matchScore: 0,
        matchingSkills: [],
        missingSkills: [],
        recommendations: [
          'ATS analysis could not be completed. Please try again.',
        ],
        cvImprovements: [],
      };
    }

    // ─────────────────────────────────────────
    // 12. EXISTING FRONTEND RESPONSE STRUCTURE
    // ─────────────────────────────────────────

    return jsonResponse({
      id: `letter-${Date.now()}`,

      createdAt: new Date().toISOString(),

      applicationLetter,

      coverLetter,

      atsAnalysis,

      employerCountry: country,

      regionalStandard: getRegionalStandard(country),
    });

  } catch (error: any) {
    console.error('Letter generation error:', error);

    return jsonResponse(
      {
        error: error?.message ||
          'Letter generation failed. Please try again.',
      },
      500
    );
  }
};

// ─────────────────────────────────────────────
// 13. CORS PREFLIGHT
// ─────────────────────────────────────────────

export const onRequestOptions: PagesFunction<Env> = async () => {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
};
