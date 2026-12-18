
import BN from "bn.js"
import { MAX_RETRY_FETCH,
	RETRY_TIME_OUT } from "./EnvironmentSettings"
import { sleep } from "./Helper"
import { USDS_MAINNET_TOKEN_MINT_ADDRESS, USDC_MAINNET_TOKEN_MINT_ADDRESS, ZERO_BN } from "./Tokens"

//1 with 18 decimals of precision
const NORMALIZER_18_DECIMALS = new BN("1000000000000000000")
const testAmount = new BN(10_000) //Simulate selling 10,000 USDC to determine if the 1:1 peg is holding
const inputAmount = testAmount.mul(new BN(1_000_000)) //6 decimals for USDC

//If any stable coin is depegged, this function will halt the transaction. When SVB went bankrupt and it deppegged it was fixed later,
//so this would protect people from getting unncessarily liquidated. Will evaluate if the true values should be allowed after depegging occurs.
export async function checkStableCoinsAndSetUSDC(env: any): Promise<BN>
{
	try
	{
		await checkJupiterUSDCPrice(env)
    await checkRaydiumUSDCPrice(env)
    await checkCarbiumUSDCPrice(env)
    
		return NORMALIZER_18_DECIMALS // Returns exactly 1.000000000000000000
	}
	catch(err: any)
	{
    throw err
  }
}

async function checkJupiterUSDCPrice(env: any)
{
	try
	{
		var response

		for(var i=1; i<=MAX_RETRY_FETCH; i++)
		{
			response = await fetch("https://api.jup.ag/swap/v2/order?" +
				new URLSearchParams(
				{
					inputMint: USDC_MAINNET_TOKEN_MINT_ADDRESS, //Sell Token
					outputMint: USDS_MAINNET_TOKEN_MINT_ADDRESS, //Buy Token
					amount: inputAmount.toString(), //1 full token
					slippageBps: "0" //Pure spot check
				}),
				{ headers: { "x-api-key": env.JUPITER_API_KEY } }
			)

			if(!response.ok)
			{
				const errorBody = await response.text()
				let errorMessage = errorBody
				try
				{
					const errorData: any = JSON.parse(errorBody)
					if(typeof errorData.error === "string")
						errorMessage = errorData.error
				}
				catch
				{
					//Keep the response body when it isn't JSON.
				}

				if(errorMessage.includes("429"))
				{
					console.log(`Jupiter returned 429 error: retrying in ${RETRY_TIME_OUT*i*2/1000} seconds`)
					await sleep(RETRY_TIME_OUT*i*2)//Exponential backoff, but shouldn't be too long for a stale ass price quote.
					continue
				}
				else
					throw new Error(`Failed to check USDC peg with Jupiter Request\n${errorMessage}`)
			}

			break
		}

		if(!response)
			throw new Error("Failed to check USDC peg with Jupiter Request")

		const data: any = await response.json()

		//Evaluate the price impact on the stablecoin pair
		const priceImpact = Math.abs(parseFloat(data.priceImpactPct))

		if(!Number.isFinite(priceImpact))//This check prevents a NAN from passing the "if(priceImpactPct > 0.025)" check
			throw new Error("Jupiter returned invalid price impact for USDC/USDS check")

		if(priceImpact > 0.025)
			throw new Error(`Jupiter USDC/USDS check is being impacted by more than: ${(priceImpact * 100).toFixed(2)}%`)

		const rawOutAmount = new BN(data.outAmount) // e.g. 9_995_000_000 (USDS is 6 decimals)

		const usdcValueIn18Decimals = rawOutAmount.mul(NORMALIZER_18_DECIMALS).div(inputAmount)

		//Check for a 1% depeg deviation
		//1% of 10^18 is 10^16
		const deviationLimit = new BN(10).pow(new BN(16))
		const currentDeviation = usdcValueIn18Decimals.sub(NORMALIZER_18_DECIMALS).abs()

		if(currentDeviation.gte(deviationLimit))
			throw new Error("🚨 ALERT: Jupiter USDC check, USDC or USDS is depegged")

    console.log("✅ Jupiter USDC Peg Check Passed")
	}
	catch(err: any)
	{
		throw err
	}
}

async function checkRaydiumUSDCPrice(env: any)
{
  try
  {
    var response 

    for(var i=1; i<=MAX_RETRY_FETCH; i++)
    {
      response = await fetch("https://transaction-v1.raydium.io/compute/swap-base-in?" +
        new URLSearchParams({
          inputMint: USDC_MAINNET_TOKEN_MINT_ADDRESS,
          outputMint: USDS_MAINNET_TOKEN_MINT_ADDRESS,
          amount: inputAmount.toString(),
          slippageBps: "0",
          txVersion: "V0"
        })
      )

      if(!response.ok)
      {
        const errorMessage = await response.text()

        if(errorMessage.includes("429"))
        {
          console.log(`Raydium returned 429 error: retrying in ${RETRY_TIME_OUT*i*2/1000} seconds`)
          await sleep(RETRY_TIME_OUT*i*2)//Exponential backoff, but shouldn't be too long for a stale ass price quote.
          continue
        }
        else
          throw new Error(`Failed to check USDC peg with Raydium Request\n${errorMessage}`)
      }

      break
    }

    if(!response)
			throw new Error("Failed to check USDC peg with Raydium Request")
    
    const data: any = await response.json()
    //console.log(`\nRaydium raw data: ${JSON.stringify(data)}`)

    if(data?.success === false)
      throw new Error(`Raydium USDC quote failed`)
    if(data?.data?.outputAmount === undefined || data?.data?.outputAmount === null)
      throw new Error(`Raydium USDC quote unavailable`)
    
    const priceImpactPct = Math.abs(parseFloat(data.data.priceImpactPct)) / 100//Has to be divided by 100 just for Raydium
    if(!Number.isFinite(priceImpactPct))//This check prevents a NAN from passing the "if(priceImpactPct > 0.025)" check
      throw new Error(`Raydium returned invalid price impact for USDC/USDS check`)

    if(priceImpactPct > 0.025)
      throw new Error(`Raydium USDC/USDS check is being impacted by more than: ${(priceImpactPct * 100).toFixed(2)}%`)

    const rawOutAmount = new BN(data.data.outputAmount) // e.g. 9_995_000_000 (USDS is 6 decimals)

		const usdcValueIn18Decimals = rawOutAmount.mul(NORMALIZER_18_DECIMALS).div(inputAmount)

		//Check for a 1% depeg deviation
		//1% of 10^18 is 10^16
		const deviationLimit = new BN(10).pow(new BN(16))
		const currentDeviation = usdcValueIn18Decimals.sub(NORMALIZER_18_DECIMALS).abs()

		if(currentDeviation.gte(deviationLimit))
			throw new Error("🚨 ALERT: Raydium USDC check, USDC or USDS is depegged")

    console.log("✅ Raydium USDC Peg Check Passed")
  }
  catch(err: any)
  {
    throw err
  }
}

async function checkCarbiumUSDCPrice(env: any)
{
  try
  {
    var response 

    for(var i=1; i<=MAX_RETRY_FETCH; i++)
    {
      response = await fetch("https://services.carbium.sh", {
        method: "POST",
        headers: { "x-api-key": env.CARBIUM_API_KEY },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "quote",
          params: [
            {
              src_mint: USDC_MAINNET_TOKEN_MINT_ADDRESS,
              dst_mint: USDS_MAINNET_TOKEN_MINT_ADDRESS,
              amount_in: inputAmount.toString(),
              slippage_bps: 0
            }
          ]
        })
      })

      if(!response.ok)
      {
        const errorMessage = await response.text()

        if(errorMessage.includes("429"))
        {
          console.log(`Carbium returned 429 error: retrying in ${RETRY_TIME_OUT*i*2/1000} seconds`)
          await sleep(RETRY_TIME_OUT*i*2)//Exponential backoff, but shouldn't be too long for a stale ass price quote.
          continue
        }
        else
          throw new Error(`Failed to check USDC peg with Carbium Request\n${errorMessage}`)
      }

      break
    }

    if(!response)
			throw new Error("Failed to check USDC peg with Carbium Request")
    
    const data: any = await response.json()
    //console.log(`\nCarbium raw data: ${JSON.stringify(data)}`)

    if(data?.result?.destAmountOut === undefined || data?.result?.destAmountOut === null)
      throw new Error(`Carbium USDC quote unavailable`)

    const rawOutAmount = new BN(data.result.destAmountOut) // e.g. 9_995_000_000 (USDS is 6 decimals)

		const usdcValueIn18Decimals = rawOutAmount.mul(NORMALIZER_18_DECIMALS).div(inputAmount)

		//Check for a 1% depeg deviation
		//1% of 10^18 is 10^16
		const deviationLimit = new BN(10).pow(new BN(16))
		const currentDeviation = usdcValueIn18Decimals.sub(NORMALIZER_18_DECIMALS).abs()

		if(currentDeviation.gte(deviationLimit))
			throw new Error("🚨 ALERT: Carbium USDC check, USDC or USDS is depegged")

    console.log("✅ Carbium USDC Peg Check Passed")
  }
  catch(err: any)
  {
    throw err
  }
}