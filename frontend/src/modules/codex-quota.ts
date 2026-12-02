const plans: Record<string,string> = {free:'Free',go:'Go',plus:'Plus',pro:'Pro',team:'Team',business:'Business',enterprise:'Enterprise',edu:'Edu'}
export function codexPlanName(value?:string) {
  if(!value || value.toLowerCase()==='unknown') return '套餐未知'
  return plans[value.toLowerCase()] || value
}
