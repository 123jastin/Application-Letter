
import { PagesFunction } from '@cloudflare/workers-types';
import { Groq } from 'groq-sdk';

type Env = {
  DB: D1Database;
  GROQ_API_KEY: string;
};

const MODEL = 'openai/gpt-oss-120b';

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
    ['Tanzania', 'Kenya', 'Uganda', 'Rwanda', 'Zambia', 'Malawi']
      .includes(country)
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
    .replace(/^\s*(?:BODY|LETTER BODY|MWILI WA BARUA)\s*:\s*/i, '')
    .trim();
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
  const contactLine = [
    phone,
    email,
  ].filter(Boolean).join(' | ');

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
// 3. AI GENERATION FUNCTION
// ─────────────────────────────────────────────

async function generateBody(
  groq: Groq,
  systemPrompt: string,
  userPrompt: string,
  maxTokens: number
): Promise<string> {
  const response = await groq.chat.completions.create({
    model: MODEL,

    messages: [
      {
        role: 'system',
        content: systemPrompt,
      },
      {
        role: 'user',
        content: userPrompt,
      },
    ],

    temperature: 0.35,
    max_tokens: maxTokens,
  });

  const body = cleanGeneratedBody(
    response.choices[0]?.message?.content || ''
  );

  if (!body) {
    throw new Error('AI returned an empty letter body.');
  }

  return body;
}

// ─────────────────────────────────────────────
// 4. SWAHILI PREMIUM WRITING STANDARD
// ─────────────────────────────────────────────

const SWAHILI_APPLICATION_PROMPT = `
Wewe ni mtaalamu na mhariri wa barua rasmi na za kitaalamu
kwa Kiswahili sanifu kinachotumika Tanzania.

Andika MWILI wa barua ya maombi ya kazi pekee.

UBORA WA LUGHA:

1. Tumia Kiswahili sanifu, fasaha, cha asili na kinachoeleweka vizuri Tanzania.
2. Tumia mtindo wa barua rasmi zinazowasilishwa serikalini,
   katika mashirika, kampuni binafsi na taasisi za kimataifa.
3. Tumia lugha ya heshima, kujiamini na unyenyekevu.
4. Hakikisha sarufi, tahajia, alama za uandishi na ujenzi wa sentensi ni sahihi.
5. Epuka tafsiri za moja kwa moja kutoka Kiingereza.
6. Epuka lugha ya mitaani, maneno yasiyo rasmi na kujisifia kupita kiasi.
7. Tumia istilahi zinazofaa taaluma na nafasi inayoombwa.
8. Epuka kurudia maneno, hoja na sentensi.
9. Usilazimishe misemo ileile katika kila barua.
10. Andika kwa mtiririko wa kawaida unaofanana na barua iliyoandikwa
    na mtaalamu mwenye uzoefu.

MPANGILIO:

Andika aya 3 hadi 4 zenye maudhui muhimu.

AYA YA KWANZA:
Tambulisha nafasi inayoombwa na kusudi la maombi.
Tumia utangulizi wa heshima unaolingana na muktadha.

AYA YA PILI:
Eleza elimu, uzoefu na ujuzi unaohusiana na nafasi.
Unganisha sifa hizo na mahitaji ya kazi.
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

USAHIHI WA TAARIFA:

- Usibuni elimu, vyeti, uzoefu, miaka ya kazi au mafanikio.
- Usibuni taasisi, majukumu au tarehe.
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

RUDISHA MWILI WA BARUA PEKEE.
Usitumie Markdown wala maelezo ya ziada.

LENGO:
Barua iwe tayari kuwasilishwa kwa mwajiri Tanzania bila
kuhitaji kuandikwa upya.
`;

// ─────────────────────────────────────────────
// 5. ENGLISH PREMIUM WRITING STANDARD
// ─────────────────────────────────────────────

const ENGLISH_APPLICATION_PROMPT = `
You are a senior professional business-letter writer and editor
specialising in premium job application letters.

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

FACTUAL ACCURACY:

- Never invent qualifications, employment history or achievements.
- Never invent institutions, dates or professional responsibilities.
- Never exaggerate abilities.
- Never claim supporting documents are attached unless confirmed.
- Use only the information supplied.

AVOID OVERUSED EXPRESSIONS:

Do not repeatedly use:
"I am excited to apply."
"I am writing to express my interest."
"I believe I am the perfect candidate."
"I am confident that I will transform your organisation."

These expressions are not completely prohibited,
but must not be overused.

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
// 6. SWAHILI AND ENGLISH COVER LETTER PROMPTS
// ─────────────────────────────────────────────

const SWAHILI_COVER_PROMPT = `
Wewe ni mtaalamu wa kuandika barua za kuambatana na maombi ya kazi
kwa Kiswahili sanifu cha Tanzania.

Andika MWILI wa barua ya kuambatana pekee.

KANUNI:

1. Tumia Kiswahili fasaha, cha asili na cha kitaalamu.
2. Andika aya 2 hadi 3.
3. Eleza kwa nini mwombaji anafaa kwa nafasi husika.
4. Unganisha sifa, elimu na ujuzi na mahitaji ya mwajiri.
5. Eleza thamani ambayo mwombaji anaweza kuleta.
6. Usirudie barua kuu ya maombi neno kwa neno.
7. Usibuni uzoefu, elimu, mafanikio au vyeti.
8. Usidai nyaraka zimeambatanishwa bila uthibitisho.
9. Epuka kujisifia kupita kiasi.
10. Usitumie tafsiri za moja kwa moja kutoka Kiingereza.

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

Return ONLY the finished cover-letter body.
Do not include the applicant's name, address, date, subject,
salutation, closing or signature.
Do not include Markdown or explanations.
`;

// ─────────────────────────────────────────────
// 7. MAIN CLOUDFLARE API
// ─────────────────────────────────────────────

export const onRequestPost: PagesFunction<Env> = async (context) => {
  try {
    const { GROQ_API_KEY } = context.env;

    if (!GROQ_API_KEY) {
      return Response.json(
        { error: 'GROQ_API_KEY not set' },
        { status: 500 }
      );
    }

    const data = await context.request.json() as RequestData;

    const groq = new Groq({
      apiKey: GROQ_API_KEY,
    });

    // Applicant information
    const fullName = safeString(
      data.personalInfo?.fullName,
      'Candidate'
    );

    const applicantAddress = formatAddressLines(
      safeString(data.personalInfo?.address)
    );

    const phone = safeString(data.personalInfo?.phone);
    const email = safeString(data.personalInfo?.email);

    // Employer information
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

    // Professional information
    const education = safeString(
      data.professionalInfo?.highestEducation,
      'Not specified'
    );

    const experience = safeString(
      data.professionalInfo?.yearsOfExperience,
      '0'
    );

    const skills = safeString(
      data.professionalInfo?.keySkills,
      'Not specified'
    );

    // Language and country
    const targetLanguage = safeString(
      data.targetLanguage,
      'English'
    );

    const isSwahili =
      targetLanguage.toLowerCase() === 'swahili';

    const country = safeString(
      data.targetCountry,
      'Tanzania'
    );

    // Attachment verification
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
      data.hasAttachments === true || attachments.length > 0;

    const attachmentInformation = hasAttachments
      ? `Confirmed attachments: ${
          attachments.length
            ? attachments.join(', ')
            : 'Supporting documents confirmed by applicant.'
        }`
      : 'No attachments confirmed. Do not claim documents are attached.';

    // Tanzania local date
    const today = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Africa/Dar_es_Salaam',
    }).format(new Date());

    // Select writing standards
    const applicationSystemPrompt = isSwahili
      ? SWAHILI_APPLICATION_PROMPT
      : ENGLISH_APPLICATION_PROMPT;

    const coverSystemPrompt = isSwahili
      ? SWAHILI_COVER_PROMPT
      : ENGLISH_COVER_PROMPT;

    // Shared applicant and job context
    const applicantContext = `
APPLICANT INFORMATION:

Name: ${fullName}
Education: ${education}
Experience: ${experience} years
Skills: ${skills}

JOB INFORMATION:

Position: ${jobTitle}
Employer: ${companyName}
Country: ${country}

JOB DESCRIPTION:

${jobDescription || 'Not supplied.'}

ATTACHMENT STATUS:

${attachmentInformation}

Use only the supplied information.
Never invent qualifications or employment history.
`;

    // ─────────────────────────────────────────
    // 8. APPLICATION LETTER GENERATION
    // ─────────────────────────────────────────

    const applicationBody = await generateBody(
      groq,
      applicationSystemPrompt,
      `${applicantContext}

Write a personalised, professional job application letter body.

Return only the finished body.
`,
      2048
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
    // 9. COVER LETTER GENERATION
    // ─────────────────────────────────────────

    const coverBody = await generateBody(
      groq,
      coverSystemPrompt,
      `${applicantContext}

Write a separate, concise and personalised cover letter body.

Do not simply copy the application letter.
Return only the finished body.
`,
      1536
    );

    const coverLetter = buildCoverLetter(
      isSwahili,
      fullName,
      coverBody
    );

    // ─────────────────────────────────────────
    // 10. ATS ANALYSIS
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

Compare the applicant's actual qualifications against the
actual requirements of the job.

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
5. Missing skills must represent important job requirements
   not demonstrated by the applicant.
6. Do not assume that an undocumented skill is definitely absent.
7. Give practical recommendations.
8. Suggest specific CV improvements.
9. Never invent qualifications or achievements.
10. If the job description is missing, explain the limitation
    through recommendations and use a cautious assessment.
11. Score must be an integer from 0 to 100.
12. Keep the arrays concise and relevant.
13. Return JSON only.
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

      // Do not fail successfully generated letters
      // because the optional ATS request failed.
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
    // 11. EXISTING FRONTEND RESPONSE STRUCTURE
    // ─────────────────────────────────────────

    return Response.json({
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

    return Response.json(
      {
        error: error?.message || 'Letter generation failed.',
      },
      {
        status: 500,
      }
    );
  }
};

// ─────────────────────────────────────────────
// 12. CORS PREFLIGHT
// ─────────────────────────────────────────────

export const onRequestOptions: PagesFunction<Env> = async () => {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  });
};
